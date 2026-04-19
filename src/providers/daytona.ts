/**
 * Daytona sandbox provider — wraps the @daytonaio/sdk.
 *
 * All SDK calls go through a shared concurrency limiter so we never burst
 * more than MAX_CONCURRENT requests at once, preventing 502 / 429 errors.
 */

import { Daytona, type Sandbox } from "@daytonaio/sdk";
import type {
  SandboxProvider,
  SandboxProviderConfig,
  SandboxInstance,
  SandboxState,
  CreateSandboxParams,
  SandboxFileSystem,
  SandboxProcess,
  SandboxGit,
  PreviewInfo,
  SshAccessInfo,
  ExecuteCommandResult,
  SessionCommandOpts,
} from "./types.js";

const MAX_CONCURRENT = 3;
const MIN_INTERVAL_MS = 150;

class ApiLimiter {
  private running = 0;
  private queue: Array<() => void> = [];
  private lastCallTime = 0;

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.running < MAX_CONCURRENT) {
      this.running++;
      return this.waitMinInterval();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.running++;
        this.waitMinInterval().then(resolve);
      });
    });
  }

  private async waitMinInterval(): Promise<void> {
    const elapsed = Date.now() - this.lastCallTime;
    if (elapsed < MIN_INTERVAL_MS) {
      await new Promise((r) => setTimeout(r, MIN_INTERVAL_MS - elapsed));
    }
    this.lastCallTime = Date.now();
  }

  private release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }
}

const limiter = new ApiLimiter();

class DaytonaSandboxInstance implements SandboxInstance {
  readonly id: string;

  constructor(private readonly sandbox: Sandbox) {
    this.id = sandbox.id;
  }

  get name(): string | undefined {
    return (this.sandbox as any).name;
  }

  get labels(): Record<string, string> | undefined {
    return (this.sandbox as any).labels;
  }

  get state(): SandboxState {
    return ((this.sandbox as any).state as SandboxState) ?? "unknown";
  }

  set state(_v: SandboxState) {
    // read-only from the outside — state is driven by the SDK
  }

  async start(timeoutSecs = 60): Promise<void> {
    await limiter.run(async () => {
      try {
        await this.sandbox.start(timeoutSecs);
      } catch (err: any) {
        if (
          err?.message?.includes?.("timeout") ||
          err?.message?.includes?.("Sandbox failed to become ready")
        ) {
          return;
        }
        throw err;
      }
    });
  }

  async stop(): Promise<void> {
    await limiter.run(async () => {
      try {
        await this.sandbox.stop();
      } catch (err: any) {
        if (
          err?.message?.includes?.("timeout") ||
          err?.message?.includes?.("Sandbox failed to become stopped")
        ) {
          return;
        }
        throw err;
      }
    });
  }

  async delete(): Promise<void> {
    await limiter.run(() => this.sandbox.delete());
  }

  async refreshState(): Promise<void> {
    if (typeof (this.sandbox as any).refreshData === "function") {
      await limiter.run(() => (this.sandbox as any).refreshData());
    }
  }

  readonly fs: SandboxFileSystem = {
    uploadFile: async (content: Buffer, remotePath: string) => {
      await this.sandbox.fs.uploadFile(content, remotePath);
    },
    downloadFile: async (remotePath: string): Promise<Buffer> => {
      return await this.sandbox.fs.downloadFile(remotePath);
    },
    createFolder: async (path: string, mode?: string) => {
      await this.sandbox.fs.createFolder(path, mode ?? "755");
    },
  };

  readonly process: SandboxProcess = {
    executeCommand: async (
      command: string,
      cwd?: string,
    ): Promise<ExecuteCommandResult> => {
      const result = await this.sandbox.process.executeCommand(command, cwd);
      return { result: result.result, exitCode: (result as any).exitCode };
    },
    createSession: async (sessionId: string) => {
      await this.sandbox.process.createSession(sessionId);
    },
    executeSessionCommand: async (
      sessionId: string,
      opts: SessionCommandOpts,
    ) => {
      return await this.sandbox.process.executeSessionCommand(sessionId, opts);
    },
  };

  readonly git: SandboxGit = {
    clone: async (
      url: string,
      path: string,
      branch?: string,
      commit?: string,
      username?: string,
      password?: string,
    ) => {
      await this.sandbox.git.clone(
        url,
        path,
        branch,
        commit,
        username,
        password,
      );
    },
  };

  async getPreviewLink(port: number): Promise<PreviewInfo> {
    const info = await limiter.run(() => this.sandbox.getPreviewLink(port));
    return { url: (info as any).url, token: (info as any).token };
  }

  async getSignedPreviewUrl(
    port: number,
    ttlSecs: number,
  ): Promise<PreviewInfo> {
    const info: any = await limiter.run(() =>
      (this.sandbox as any).getSignedPreviewUrl(port, ttlSecs),
    );
    return { url: info.url, token: info.token };
  }

  async createSshAccess(expiresInMinutes: number): Promise<SshAccessInfo> {
    const access = await limiter.run(() =>
      this.sandbox.createSshAccess(expiresInMinutes),
    );
    return {
      sshCommand: access.sshCommand,
      expiresAt: String(access.expiresAt),
    };
  }
}

export class DaytonaSandboxProvider implements SandboxProvider {
  readonly type = "daytona" as const;
  private daytona: Daytona | null = null;

  constructor(private readonly config: SandboxProviderConfig = {}) {}

  async initialize(): Promise<void> {
    this.daytona = new Daytona({
      apiKey: this.config.apiKey,
      apiUrl: this.config.apiUrl,
    });
  }

  async create(params: CreateSandboxParams): Promise<SandboxInstance> {
    if (!this.daytona) throw new Error("DaytonaSandboxProvider not initialized");
    const daytona = this.daytona;
    const CREATION_TIMEOUT_SECS = 120;
    const sandbox = await limiter.run(() =>
      daytona.create(
        {
          snapshot: params.snapshot,
          autoStopInterval: params.autoStopInterval ?? 0,
          autoDeleteInterval: params.autoDeleteInterval ?? -1,
          autoArchiveInterval: params.autoArchiveInterval ?? 0,
          envVars: params.envVars,
          labels: params.labels,
          name: params.name,
          public: params.public,
        },
        { timeout: CREATION_TIMEOUT_SECS },
      ),
    );
    return new DaytonaSandboxInstance(sandbox);
  }

  async get(sandboxId: string): Promise<SandboxInstance> {
    if (!this.daytona) throw new Error("DaytonaSandboxProvider not initialized");
    const daytona = this.daytona;
    const sandbox = await limiter.run(() => daytona.get(sandboxId));
    return new DaytonaSandboxInstance(sandbox);
  }

  async list(): Promise<SandboxInstance[]> {
    if (!this.daytona) throw new Error("DaytonaSandboxProvider not initialized");
    const daytona = this.daytona;
    const result = await limiter.run(() => daytona.list());
    const sandboxes = (result as any).items ?? result;
    return (Array.isArray(sandboxes) ? sandboxes : []).map(
      (s: Sandbox) => new DaytonaSandboxInstance(s),
    );
  }
}
