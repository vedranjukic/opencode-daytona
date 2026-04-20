/**
 * SSH client wrapper around Daytona's short-lived signed access.
 *
 * Each sandbox can mint a disposable ssh command via
 * `sandbox.createSshAccess(minutes)`. This module:
 *   1. Parses that command into structured connection info.
 *   2. Refreshes the grant proactively (5 min before expiry).
 *   3. Writes a throwaway `ssh_config` with `ControlMaster auto` so that
 *      subsequent `ssh` / `rsync` invocations multiplex over a single TCP
 *      connection to the sandbox.
 *   4. Exposes typed helpers (`exec`, `pipeIn`, `rsync`) that callers use
 *      instead of shelling out directly.
 *   5. Detects whether `ssh` / `rsync` are available on PATH and surfaces
 *      that to higher layers for fallback selection.
 */

import { spawn, execSync, type SpawnOptions, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Readable } from "node:stream";
import type { SandboxInstance, SshAccessInfo } from "../providers/types.js";

/**
 * Thrown by `SshClient.ensureAccess()` when the Daytona grant cannot be
 * used from a plain `ssh` / `rsync` process on the host (e.g. the
 * username-token grants introduced in Daytona's newer API). Callers
 * should catch this and fall back to a non-ssh transport.
 */
export class SshUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshUnavailableError";
  }
}

export interface ParsedSshCommand {
  user: string;
  host: string;
  port: number;
  /**
   * Absolute path to the private key file, if the ssh command supplies
   * one via `-i`. Daytona's current `createSshAccess` grant uses a
   * token-in-username scheme (the `user` field itself is a short-lived
   * bearer credential) and returns no `-i` flag, so this is optional.
   */
  identityFile: string | null;
}

/**
 * Parse a Daytona-style ssh command into structured connection info.
 *
 * Handles the common variants seen in the wild, where `-i`, `-p` and
 * `-o` flags can appear in any order before the `user@host`. `-i` is
 * optional — Daytona's newer API returns a bare `ssh <token>@host` that
 * authenticates via the ephemeral token embedded in the username.
 */
export function parseSshCommand(cmd: string): ParsedSshCommand {
  const parts = cmd.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh") {
    throw new Error(`Invalid ssh command: ${cmd}`);
  }

  let user: string | null = null;
  let host: string | null = null;
  let port = 22;
  let identityFile: string | null = null;

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p === "-i") {
      identityFile = parts[++i];
    } else if (p === "-p") {
      port = parseInt(parts[++i], 10);
    } else if (p === "-o") {
      i++; // skip option key=value
    } else if (p.includes("@") && !p.startsWith("-")) {
      const [u, h] = p.split("@");
      user = u;
      host = h;
    }
  }

  if (!user || !host) {
    throw new Error(`Could not determine user@host from ssh command: ${cmd}`);
  }

  return { user, host, port, identityFile };
}

// ── Capability detection ────────────────────────────────────────────

interface Capabilities {
  ssh: boolean;
  rsync: boolean;
}

let capCache: Capabilities | null = null;

export function detectCapabilities(): Capabilities {
  if (capCache) return capCache;
  const has = (bin: string) => {
    try {
      execSync(`command -v ${bin}`, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  capCache = { ssh: has("ssh"), rsync: has("rsync") };
  return capCache;
}

/** Test-only: reset the capability cache. */
export function _resetCapabilitiesForTests(): void {
  capCache = null;
}

// ── SshClient ──────────────────────────────────────────────────────

export interface SshClientOptions {
  sandbox: SandboxInstance;
  /** Where to write the ssh_config + identity-file copies. */
  cacheDir?: string;
  /** How long to request the ssh grant for, minutes. Default 60. */
  grantMinutes?: number;
  /** Refresh window, seconds before expiry. Default 300. */
  refreshSkewSecs?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class SshClient {
  private readonly sandbox: SandboxInstance;
  /** Sandbox id used as the ssh-config Host alias (`daytona-<id>`). */
  get sandboxId(): string {
    return this.sandbox.id;
  }
  /** The Host alias this client authenticates against. */
  get hostAlias(): string {
    return `daytona-${this.sandbox.id}`;
  }
  /** Absolute path to the managed ssh_config (only valid after first access). */
  get configPathIfReady(): string | null {
    return this.configPath;
  }
  private readonly grantMinutes: number;
  private readonly refreshSkewSecs: number;
  private readonly cacheDir: string;
  private parsed: ParsedSshCommand | null = null;
  private expiresAt = 0;
  private configPath: string | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(opts: SshClientOptions) {
    this.sandbox = opts.sandbox;
    this.grantMinutes = opts.grantMinutes ?? 60;
    this.refreshSkewSecs = opts.refreshSkewSecs ?? 300;
    this.cacheDir =
      opts.cacheDir ??
      join(
        process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
        "opencode-daytona",
        "ssh",
        this.sandbox.id,
      );
  }

  /** Get (and refresh if needed) the structured access info. */
  async ensureAccess(): Promise<ParsedSshCommand> {
    const now = Date.now();
    if (!this.parsed || now >= this.expiresAt - this.refreshSkewSecs * 1000) {
      if (!this.refreshing) {
        this.refreshing = this.refresh().finally(() => {
          this.refreshing = null;
        });
      }
      await this.refreshing;
    }
    return this.parsed!;
  }

  /** Path to the generated ssh_config. */
  async ensureConfigPath(): Promise<string> {
    await this.ensureAccess();
    return this.configPath!;
  }

  private async refresh(): Promise<void> {
    const access: SshAccessInfo = await this.sandbox.createSshAccess(this.grantMinutes);
    const parsed = parseSshCommand(access.sshCommand);

    if (!parsed.identityFile) {
      // Newer Daytona grants embed the credential in the username and
      // skip `-i` entirely. We can't locally materialize an ssh_config
      // that authenticates without either a private key or a dedicated
      // ssh helper, so surface this as a typed error and let callers
      // fall back to a non-ssh transport (e.g. SDK file upload).
      throw new SshUnavailableError(
        `Daytona ssh grant has no identity file; username-token auth ` +
          `is not supported by the local ssh client. Command was: ${access.sshCommand}`,
      );
    }

    mkdirSync(this.cacheDir, { recursive: true });

    // Copy the identity file into the cache dir so it survives if Daytona
    // reuses the original path; we also guarantee 0600 perms.
    const idTarget = join(this.cacheDir, "id");
    if (existsSync(parsed.identityFile)) {
      const { readFileSync } = await import("node:fs");
      writeFileSync(idTarget, readFileSync(parsed.identityFile));
    }
    chmodSync(idTarget, 0o600);

    const socketPath = join(this.cacheDir, "cm.sock");
    const configPath = join(this.cacheDir, "config");

    const body = [
      `Host daytona-${this.sandbox.id}`,
      `  HostName ${parsed.host}`,
      `  User ${parsed.user}`,
      `  Port ${parsed.port}`,
      `  IdentityFile ${idTarget}`,
      `  IdentitiesOnly yes`,
      `  StrictHostKeyChecking no`,
      `  UserKnownHostsFile /dev/null`,
      `  ControlMaster auto`,
      `  ControlPersist 60s`,
      `  ControlPath ${socketPath}`,
      "",
    ].join("\n");

    writeFileSync(configPath, body);
    chmodSync(configPath, 0o600);

    const maybeExpires = Number(access.expiresAt);
    const parsedExpiry = Number.isFinite(maybeExpires)
      ? maybeExpires > 1e12
        ? maybeExpires
        : maybeExpires * 1000
      : Date.parse(access.expiresAt);
    this.expiresAt = Number.isFinite(parsedExpiry)
      ? parsedExpiry
      : Date.now() + this.grantMinutes * 60_000;
    this.parsed = parsed;
    this.configPath = configPath;
  }

  /** Best-effort cleanup of the cache dir. */
  async dispose(): Promise<void> {
    try {
      rmSync(this.cacheDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    this.parsed = null;
  }

  // ── Shell helpers ─────────────────────────────────────────────────

  private hostSelector(): string {
    return `daytona-${this.sandbox.id}`;
  }

  /** Run an ssh command and capture stdout/stderr. */
  async exec(command: string, opts: SpawnOptions = {}): Promise<ExecResult> {
    const configPath = await this.ensureConfigPath();
    return await new Promise((resolve, reject) => {
      const child = spawn(
        "ssh",
        ["-F", configPath, this.hostSelector(), command],
        { stdio: ["ignore", "pipe", "pipe"], ...opts },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d.toString()));
      child.stderr?.on("data", (d) => (stderr += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ stdout, stderr, code: code ?? -1 }));
    });
  }

  /** Pipe a readable stream into a remote command's stdin. */
  pipeIn(command: string, stream: Readable): Promise<ExecResult> {
    return new Promise(async (resolve, reject) => {
      try {
        const configPath = await this.ensureConfigPath();
        const child: ChildProcess = spawn(
          "ssh",
          ["-F", configPath, this.hostSelector(), command],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d) => (stdout += d.toString()));
        child.stderr?.on("data", (d) => (stderr += d.toString()));
        child.on("error", reject);
        child.on("close", (code) =>
          resolve({ stdout, stderr, code: code ?? -1 }),
        );
        stream.on("error", reject);
        stream.pipe(child.stdin!);
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Run `rsync` with the managed ssh_config wired up. Caller supplies the
   * rest of the argument list; the ssh `-e` flag is injected automatically.
   * Returns rsync's exit code.
   */
  async rsync(args: string[], opts: SpawnOptions = {}): Promise<ExecResult> {
    const configPath = await this.ensureConfigPath();
    return await new Promise((resolve, reject) => {
      const child = spawn(
        "rsync",
        ["-e", `ssh -F ${configPath}`, ...args],
        { stdio: ["ignore", "pipe", "pipe"], ...opts },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d.toString()));
      child.stderr?.on("data", (d) => (stderr += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ stdout, stderr, code: code ?? -1 }));
    });
  }
}
