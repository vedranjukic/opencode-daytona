/**
 * In-memory FakeSandboxProvider that satisfies the SandboxProvider interface
 * for integration tests. It runs a real `FakeOpenCodeServe` HTTP server
 * locally per sandbox to make HTTP proxying observable end-to-end.
 *
 * SSH, git clone, and file-system uploads are stubbed to mutate an in-memory
 * file map; the `rsync-over-ssh` transport in the real plugin will fall
 * through to the SDK-level `fs.uploadFile` path when `ssh` is not available.
 * Tests that specifically exercise rsync use the real-Daytona e2e suite.
 */

import { randomUUID } from "node:crypto";
import type {
  SandboxFileSystem,
  SandboxGit,
  SandboxInstance,
  SandboxProcess,
  SandboxProvider,
  SandboxState,
  SessionCommandOpts,
  CreateSandboxParams,
  PreviewInfo,
  SshAccessInfo,
} from "../../src/providers/types.js";
import {
  startFakeOpenCodeServe,
  type FakeOpenCodeServe,
} from "./fake-opencode-serve.js";

export interface FakeSandboxSnapshot {
  id: string;
  name?: string;
  labels?: Record<string, string>;
  state: SandboxState;
  files: Map<string, Buffer>;
  envVars: Record<string, string>;
  serve: FakeOpenCodeServe;
  /** Commands executed via createSession/executeSessionCommand. */
  sessionLog: Array<{ session: string; command: string; async?: boolean }>;
  /** Commands executed via `process.executeCommand` (non-session). */
  execLog: string[];
  /**
   * Auto-stop / auto-archive intervals the provider was asked to
   * create this sandbox with. Captured so tests can assert the
   * adaptor threaded config.workspace.autoStopMinutes through.
   */
  createParams: {
    autoStopInterval?: number;
    autoArchiveInterval?: number;
    autoDeleteInterval?: number;
    snapshot?: string;
  };
  /**
   * Each call to `git.clone`, captured so tests can tell whether the
   * clone path ran (and what commit/branch was requested).
   */
  cloneLog: Array<{
    url: string;
    path: string;
    branch?: string;
    commit?: string;
  }>;
  /** Emulated TTL window for signed URLs; URLs signed outside this go 403. */
  signedUrls: Array<{ token: string; expiresAt: number; port: number }>;
  /** Controls injectable faults for tests. */
  faults: {
    /**
     * If set, `getSignedPreviewUrl` resolves to a URL that routes through
     * the supplied "expired mode" wrapper — the fake opencode serve will
     * return 403 until `faults.expired` is cleared.
     */
    expired: boolean;
    signFail: boolean;
    /**
     * If set, every `git.clone` call throws. Used by the git-seed
     * fallback test to force the auto-mode to drop through to the
     * bundle path.
     */
    cloneFails: boolean;
  };
}

export class FakeSandboxProvider implements SandboxProvider {
  readonly type = "daytona" as const;
  readonly sandboxes = new Map<string, FakeSandboxSnapshot>();
  /** Test knob — when true, sandboxes auto-stop after each created=>stopped cycle. */
  autoStopAfterCreate = false;

  async initialize(): Promise<void> {
    /* noop */
  }

  async create(params: CreateSandboxParams): Promise<SandboxInstance> {
    const id = `sbx-${randomUUID()}`;
    const serve = await startFakeOpenCodeServe();
    const snap: FakeSandboxSnapshot = {
      id,
      name: params.name,
      labels: params.labels,
      state: "started",
      files: new Map(),
      envVars: { ...(params.envVars ?? {}) },
      serve,
      sessionLog: [],
      execLog: [],
      cloneLog: [],
      createParams: {
        autoStopInterval: params.autoStopInterval,
        autoArchiveInterval: params.autoArchiveInterval,
        autoDeleteInterval: params.autoDeleteInterval,
        snapshot: params.snapshot,
      },
      signedUrls: [],
      faults: { expired: false, signFail: false, cloneFails: false },
    };
    this.sandboxes.set(id, snap);
    return new FakeSandbox(snap, this);
  }

  async get(id: string): Promise<SandboxInstance> {
    const snap = this.sandboxes.get(id);
    if (!snap) throw new Error(`Sandbox not found: ${id}`);
    return new FakeSandbox(snap, this);
  }

  async list(): Promise<SandboxInstance[]> {
    return [...this.sandboxes.values()].map((snap) => new FakeSandbox(snap, this));
  }

  async shutdown(): Promise<void> {
    for (const snap of this.sandboxes.values()) {
      await snap.serve.close();
    }
    this.sandboxes.clear();
  }
}

export class FakeSandbox implements SandboxInstance {
  readonly id: string;
  readonly snap: FakeSandboxSnapshot;
  constructor(snap: FakeSandboxSnapshot, readonly provider: FakeSandboxProvider) {
    this.id = snap.id;
    this.snap = snap;
  }
  get name() {
    return this.snap.name;
  }
  get labels() {
    return this.snap.labels;
  }
  get state(): SandboxState {
    return this.snap.state;
  }
  set state(v: SandboxState) {
    this.snap.state = v;
  }
  async start(): Promise<void> {
    this.snap.state = "started";
  }
  async stop(): Promise<void> {
    this.snap.state = "stopped";
  }
  async delete(): Promise<void> {
    await this.snap.serve.close();
    this.provider.sandboxes.delete(this.id);
    this.snap.state = "stopped";
  }
  async refreshState(): Promise<void> {
    /* noop */
  }

  fs: SandboxFileSystem = {
    uploadFile: async (content: Buffer, remotePath: string) => {
      this.snap.files.set(remotePath, content);
    },
    downloadFile: async (remotePath: string): Promise<Buffer> => {
      const f = this.snap.files.get(remotePath);
      if (!f) throw new Error(`No file: ${remotePath}`);
      return f;
    },
    createFolder: async () => {
      /* noop in fake fs */
    },
  };

  /** Session command log (shared with the snapshot so every FakeSandbox
   *  view of the same sandbox sees the same commands). */
  get sessionLog(): Array<{ session: string; command: string; async?: boolean }> {
    return this.snap.sessionLog;
  }

  /** Commands executed via `process.executeCommand` (non-session). */
  get execLog(): string[] {
    return this.snap.execLog;
  }

  /** Record of `git.clone` invocations against this sandbox. */
  get cloneLog(): FakeSandboxSnapshot["cloneLog"] {
    return this.snap.cloneLog;
  }

  process: SandboxProcess = {
    executeCommand: async (command: string) => {
      this.snap.execLog.push(command);
      // Minimal stubbed replies so runtime bootstrap code can probe the
      // sandbox without hitting a shell.
      if (/\buname -m\b/.test(command)) {
        return { result: "x86_64\n", exitCode: 0 };
      }
      if (/\btest -x .*opencode-daytona-proxy\b/.test(command)) {
        // Pretend the pre-baked binary is there so we skip the upload
        // path — tests don't need to read real linux binaries off disk.
        return { result: "yes\n", exitCode: 0 };
      }
      // `waitForPortInSandbox` probes a TCP port via bash /dev/tcp. In
      // tests we short-circuit to "listening" so `startLocalProxy` returns
      // immediately. Tests that want to exercise the failure path can
      // override this per-test.
      if (/\/dev\/tcp\//.test(command)) {
        return { result: "", exitCode: 0 };
      }
      const printenvMatch = /^printenv\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(
        command.trim(),
      );
      if (printenvMatch) {
        const key = printenvMatch[1]!;
        const value = this.snap.envVars[key];
        return {
          result: value != null ? `${value}\n` : "",
          exitCode: value != null ? 0 : 1,
        };
      }
      return { result: "", exitCode: 0 };
    },
    createSession: async (sessionId: string) => {
      if (!this.snap.sessionLog.find((c) => c.session === sessionId && c.command === "__created__")) {
        this.snap.sessionLog.push({ session: sessionId, command: "__created__" });
      }
    },
    executeSessionCommand: async (sessionId: string, opts: SessionCommandOpts) => {
      this.snap.sessionLog.push({ session: sessionId, command: opts.command, async: opts.async });
      return { result: "", exitCode: 0 };
    },
  };

  git: SandboxGit = {
    clone: async (
      url: string,
      path: string,
      branch?: string,
      commit?: string,
    ) => {
      this.snap.cloneLog.push({ url, path, branch, commit });
      if (this.snap.faults.cloneFails) {
        throw new Error("fake clone failure");
      }
      this.snap.files.set(
        `${path}/.git/cloned-from`,
        Buffer.from(`${url}\n${branch ?? ""}`),
      );
    },
  };

  async getPreviewLink(port: number): Promise<PreviewInfo> {
    // Unsigned link maps directly at our fake serve's URL.
    return { url: this.snap.serve.baseUrl };
  }

  async getSignedPreviewUrl(port: number, ttlSecs: number): Promise<PreviewInfo> {
    if (this.snap.faults.signFail) throw new Error("sign failed");
    const token = randomUUID();
    const expiresAt = Date.now() + ttlSecs * 1000;
    this.snap.signedUrls.push({ token, expiresAt, port });
    const url = new URL(this.snap.serve.baseUrl);
    url.searchParams.set("sig", token);
    url.searchParams.set("exp", String(expiresAt));
    if (this.snap.faults.expired) {
      // "expired" mode toggles the fake serve into 403 mode; URL still routes.
      this.snap.serve.setExpired(true);
    } else {
      this.snap.serve.setExpired(false);
    }
    return { url: url.toString(), token };
  }

  async createSshAccess(expiresInMinutes: number): Promise<SshAccessInfo> {
    // We expose a fake ssh-style command string; the ssh client parser must
    // cope, but real transport falls back to SDK in tests.
    const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000).toISOString();
    return {
      sshCommand: `ssh -i /tmp/fake-id -p 22 daytona-${this.id}@ssh.fake.local`,
      expiresAt,
    };
  }
}
