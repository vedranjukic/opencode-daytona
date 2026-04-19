/**
 * Daytona sandbox interface.
 *
 * Trimmed-down shape of the uniform sandbox-provider abstraction; retains
 * only what this plugin needs (Daytona-specific). The shape is kept so that
 * future providers (Docker, Apple Container, Local) can slot in without
 * rewriting the rest of the plugin.
 */

export type SandboxState =
  | "started"
  | "stopped"
  | "starting"
  | "stopping"
  | "error"
  | "archived"
  | "unknown";

export interface CreateSandboxParams {
  /** Daytona snapshot name. */
  snapshot?: string;
  /** Disable auto-stop (0 = never). Minutes. */
  autoStopInterval?: number;
  /** Auto-delete interval in minutes (-1 = never, 0 = immediately on stop). */
  autoDeleteInterval?: number;
  /** Auto-archive interval in minutes (0 = max/30 days). */
  autoArchiveInterval?: number;
  /** Environment variables injected at creation time. */
  envVars?: Record<string, string>;
  /** Metadata labels. */
  labels?: Record<string, string>;
  /** Human-readable sandbox name. */
  name?: string;
  /** Whether the sandbox should be publicly accessible. */
  public?: boolean;
}

export interface SandboxFileSystem {
  uploadFile(content: Buffer, remotePath: string): Promise<void>;
  downloadFile(remotePath: string): Promise<Buffer>;
  createFolder(path: string, mode?: string): Promise<void>;
}

export interface ExecuteCommandResult {
  result?: string;
  exitCode?: number;
}

export interface SessionCommandOpts {
  command: string;
  async?: boolean;
}

export interface SandboxProcess {
  executeCommand(command: string, cwd?: string): Promise<ExecuteCommandResult>;
  createSession(sessionId: string): Promise<void>;
  executeSessionCommand(
    sessionId: string,
    opts: SessionCommandOpts,
  ): Promise<unknown>;
}

export interface SandboxGit {
  clone(
    url: string,
    path: string,
    branch?: string,
    commit?: string,
    username?: string,
    password?: string,
  ): Promise<void>;
}

export interface PreviewInfo {
  url: string;
  token?: string;
}

export interface SshAccessInfo {
  /**
   * Ready-to-use `ssh` command string, e.g.
   *   ssh -i /some/key -p 22 daytona-<id>@ssh.app.daytona.io
   * Contains every argument needed to connect (user@host, identity file, port).
   */
  sshCommand: string;
  /** ISO-8601 or epoch-ms string; format is provider-specific. */
  expiresAt: string;
}

export interface SandboxInstance {
  readonly id: string;
  readonly name?: string;
  readonly labels?: Record<string, string>;
  state: SandboxState;

  start(timeoutSecs?: number): Promise<void>;
  stop(): Promise<void>;
  delete(): Promise<void>;
  refreshState(): Promise<void>;

  fs: SandboxFileSystem;
  process: SandboxProcess;
  git: SandboxGit;

  getPreviewLink(port: number): Promise<PreviewInfo>;
  getSignedPreviewUrl(port: number, ttlSecs: number): Promise<PreviewInfo>;
  createSshAccess(expiresInMinutes: number): Promise<SshAccessInfo>;
}

export interface SandboxProviderConfig {
  /** Daytona API key. Read from @daytonaio/sdk env (DAYTONA_API_KEY) if unset. */
  apiKey?: string;
  /** Daytona API URL. */
  apiUrl?: string;
}

export interface SandboxProvider {
  readonly type: "daytona";
  initialize(): Promise<void>;
  create(params: CreateSandboxParams): Promise<SandboxInstance>;
  get(sandboxId: string): Promise<SandboxInstance>;
  list(): Promise<SandboxInstance[]>;
}
