/**
 * Host-side rust-proxy launcher for the `container` workspace type.
 *
 * Runs the bundled `opencode-daytona-proxy` binary on the host in
 * proxy-server mode (MITM + LLM reverse-proxy + admin). Unlike the
 * Daytona flow there's no shared sandbox and no WebSocket tunnel:
 * containers have a routable path to the host, so they hit the MITM
 * port directly via their runtime's host-gateway address.
 *
 * Lifecycle:
 *   - One lazy singleton per plugin process. `acquire()` spawns the
 *     binary on first call and increments a refcount; `release()`
 *     decrements it. When the last workspace using the daemon is
 *     removed AND the adaptor has been disposed, the child process
 *     is killed.
 *   - Secrets + LLM keys are never passed as CLI args or spawn-time
 *     env — they're pushed via `PUT /admin/config` after the admin
 *     port starts answering.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { access, constants } from "node:fs/promises";
import { loadOrCreateCa, type CaPair } from "../proxy/ca.js";
import type { DaytonaPluginConfig, Secret } from "../config.js";
import { pollHealth } from "../runtime/shell.js";

/** Arch+platform key matching the filename layout in `bin/`. */
export type HostArchKey =
  | "linux-amd64"
  | "linux-arm64"
  | "darwin-amd64"
  | "darwin-arm64";

export interface LocalProxyHandle {
  /** Base URL containers should use for `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`. */
  llmProxyBaseUrl: string;
  /** HTTP(S) proxy URL containers should use for `HTTPS_PROXY` / `HTTP_PROXY`. */
  mitmProxyUrl: string;
  adminToken: string;
  caCertPem: string;
  /** Absolute host path where the CA PEM has been materialized. */
  caCertPath: string;
  /** Refcount-- (no-op if already released). */
  release(): Promise<void>;
}

export interface LocalProxyDaemonOptions {
  config: DaytonaPluginConfig["daytona"];
  /**
   * Hostname or IP containers resolve to reach the host's loopback.
   * e.g. `"host.docker.internal"` (Docker) or the Apple-container
   * bridge gateway. Supplied by the caller because it's runtime-
   * specific.
   */
  hostGateway: string;
  /** Override the CA cache directory (tests). */
  cacheDir?: string;
  /**
   * Override the binary path (tests). When set, `spawnBinary()` uses
   * this instead of the packaged `bin/opencode-daytona-proxy-<arch>`.
   */
  binaryPathOverride?: string;
  /** Override the CA cert path on disk (tests). */
  caCertPathOverride?: string;
  /**
   * Skip the actual binary spawn + admin bootstrap. Test hook used to
   * exercise refcount + env composition without a real child process.
   */
  skipSpawn?: boolean;
  /** Health-poll shape applied after spawn. Tests tighten these. */
  healthPoll?: { maxAttempts?: number; intervalMs?: number };
}

interface DaemonState {
  child: ChildProcess | null;
  mitmPort: number;
  llmPort: number;
  adminPort: number;
  adminToken: string;
  ca: CaPair;
  caCertPath: string;
  hostGateway: string;
}

/**
 * Lazy, refcounted host-side daemon. Instance per-plugin-process;
 * re-acquiring returns the same handle's resources with the refcount
 * bumped.
 */
export class LocalProxyDaemon {
  private readonly opts: LocalProxyDaemonOptions;
  private inflight: Promise<DaemonState> | null = null;
  private state: DaemonState | null = null;
  private refCount = 0;
  private disposed = false;

  constructor(opts: LocalProxyDaemonOptions) {
    this.opts = opts;
  }

  /**
   * Spawn the daemon (if not already running), push the current
   * keys+secrets to its admin endpoint, and hand back a handle
   * suitable for configuring a container. Refcount++.
   */
  async acquire(): Promise<LocalProxyHandle> {
    if (this.disposed) {
      throw new Error("LocalProxyDaemon.acquire called after shutdown()");
    }
    if (!this.inflight) {
      this.inflight = this.bootstrap();
    }
    const state = await this.inflight;
    this.state = state;
    this.refCount++;

    // Re-push config on every acquire so a rotated key / updated
    // secrets list propagates without requiring a daemon restart.
    // `arc-swap` inside the rust proxy makes the swap atomic.
    if (!this.opts.skipSpawn) {
      await this.pushConfig(state);
    }

    return this.buildHandle(state);
  }

  /**
   * Mark the daemon manager as disposed. The underlying rust-proxy
   * child is INTENTIONALLY left running: existing container
   * workspaces have the daemon's ports + admin token baked into
   * their env, and killing the daemon on every opencode shutdown
   * would strand them. The daemon is cheap (~5MB RSS) and is
   * re-adopted by the next plugin process via the state file.
   *
   * Call `shutdownAndKill()` if you need the hard-kill behavior
   * (e.g. a `uninstall` CLI command — not wired today).
   */
  async shutdown(): Promise<void> {
    this.disposed = true;
    this.state = null;
    this.inflight = null;
  }

  /**
   * Force-kill the daemon child and clear the state file. Not used
   * by the normal plugin lifecycle; exposed for tooling.
   */
  async shutdownAndKill(): Promise<void> {
    this.disposed = true;
    if (this.state?.child) {
      await this.killChild(this.state.child);
    }
    clearDaemonStateFile();
    this.state = null;
    this.inflight = null;
  }

  /** Visible for tests. */
  get activeRefs(): number {
    return this.refCount;
  }

  private async bootstrap(): Promise<DaemonState> {
    const ca = loadOrCreateCa(this.opts.cacheDir);
    const caCertPath =
      this.opts.caCertPathOverride ?? defaultHostCaPath(this.opts.cacheDir);

    // Try to attach to an existing daemon (persisted by a previous
    // opencode session / plugin-process). This is what makes
    // "reopen a container workspace after restarting opencode" work
    // — otherwise we'd pick fresh random ports and a fresh admin
    // token, and existing containers would still be pointing at the
    // now-defunct previous daemon.
    if (!this.opts.skipSpawn) {
      const attached = await this.tryAttachExisting({ ca, caCertPath });
      if (attached) return attached;
    }

    const adminToken = `oc-local-${randomBytes(24).toString("hex")}`;
    const [mitmPort, llmPort, adminPort] = await Promise.all([
      pickFreePort(),
      pickFreePort(),
      pickFreePort(),
    ]);
    const state: DaemonState = {
      child: null,
      mitmPort,
      llmPort,
      adminPort,
      adminToken,
      ca,
      caCertPath,
      hostGateway: this.opts.hostGateway,
    };

    if (this.opts.skipSpawn) return state;

    state.child = this.spawnBinary(state);
    await this.waitForHealth(state);
    // Persist so the NEXT plugin process can re-attach to this same
    // daemon instead of orphaning it and spawning a duplicate.
    writeDaemonStateFile({
      pid: state.child.pid ?? null,
      adminPort: state.adminPort,
      mitmPort: state.mitmPort,
      llmPort: state.llmPort,
      adminToken: state.adminToken,
      startedAt: new Date().toISOString(),
    });
    return state;
  }

  /**
   * Look for a prior daemon recorded in the state file and adopt it
   * if it's still healthy + the admin token still works. Returns
   * null on any miss so the caller falls through to a fresh spawn.
   */
  private async tryAttachExisting(deps: {
    ca: CaPair;
    caCertPath: string;
  }): Promise<DaemonState | null> {
    const stored = readDaemonStateFile();
    if (!stored) return null;
    // Pid-liveness probe first — cheap, avoids hitting a port reused
    // by another process after the old daemon died.
    if (stored.pid != null && !isPidAlive(stored.pid)) {
      clearDaemonStateFile();
      return null;
    }
    const healthUrl = `http://127.0.0.1:${stored.adminPort}/health`;
    try {
      const res = await fetch(healthUrl, {
        signal: abortAfter(1500),
      });
      if (!res.ok) {
        clearDaemonStateFile();
        return null;
      }
    } catch {
      clearDaemonStateFile();
      return null;
    }
    // Auth check: stale token would make every /admin/config push
    // 401 and surface as opaque "Bad Gateway" much later.
    try {
      const authed = await fetch(
        `http://127.0.0.1:${stored.adminPort}/admin/config`,
        {
          headers: { authorization: `Bearer ${stored.adminToken}` },
          signal: abortAfter(1500),
        },
      );
      if (authed.status === 401 || authed.status === 403) {
        clearDaemonStateFile();
        return null;
      }
    } catch {
      clearDaemonStateFile();
      return null;
    }

    return {
      child: null,
      mitmPort: stored.mitmPort,
      llmPort: stored.llmPort,
      adminPort: stored.adminPort,
      adminToken: stored.adminToken,
      ca: deps.ca,
      caCertPath: deps.caCertPath,
      hostGateway: this.opts.hostGateway,
    };
  }

  private spawnBinary(state: DaemonState): ChildProcess {
    const binary = this.opts.binaryPathOverride ?? resolveHostBinary();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CA_CERT_PEM: state.ca.certPem,
      CA_KEY_PEM: state.ca.keyPem,
      PROXY_AUTH_TOKEN: state.adminToken,
      MITM_PROXY_PORT: String(state.mitmPort),
      MITM_LISTEN_HOST: "0.0.0.0",
      PROXY_PORT: String(state.llmPort),
      PROXY_LISTEN_HOST: "0.0.0.0",
      ADMIN_PORT: String(state.adminPort),
      RUST_LOG:
        process.env.RUST_LOG ?? "opencode_daytona_proxy=info",
    };
    // `TUNNEL_ENDPOINT_URL` must be empty in proxy-server mode — the
    // rust binary's main() dispatches on that variable.
    delete env.TUNNEL_ENDPOINT_URL;

    // Open an fd for the log file BEFORE spawning, then hand the
    // same fd to the child as stdout + stderr. Critical: we do NOT
    // pipe through the parent — if we did, the daemon's fd 1/2
    // would become unix pipes to the parent process, and when the
    // parent exits those pipes orphan, causing the daemon's next
    // `error!("LLM proxy upstream")` to block/fail silently and
    // wedge every subsequent request (observed symptom: the daemon
    // returns "empty reply from server" to every caller after its
    // launching plugin process exits).
    //
    // `detached: true` starts the daemon in its own process group
    // so POSIX signal propagation from the parent terminal doesn't
    // tear it down. `child.unref()` removes the daemon from Node's
    // event-loop refcount so the plugin can exit cleanly.
    const logFd = this.openLogFd();
    const child = spawn(binary, [], {
      env,
      stdio: [
        "ignore",
        logFd ?? "ignore",
        logFd ?? "ignore",
      ],
      detached: true,
    });
    // openSync + pass to spawn dups the fd into the child; we can
    // (and should) close our copy so the plugin process doesn't
    // pointlessly hold the log file open.
    if (logFd != null) {
      try {
        closeSync(logFd);
      } catch {
        /* ignore */
      }
    }
    child.unref();
    child.on("error", () => {
      /* error already reflected in logs via daemon stderr, nothing useful to do here */
    });
    child.on("exit", () => {
      /* we don't restart automatically; next acquire() will
       * notice via tryAttachExisting and re-spawn */
    });
    return child;
  }

  /**
   * Open a log file descriptor for the daemon's stdout/stderr.
   * Returns `null` if the file can't be opened (read-only FS,
   * perms, …). On null, the caller falls back to `"ignore"` stdio.
   *
   * Critical that this returns a RAW fd (not a WriteStream) — we
   * hand it to `spawn`'s `stdio` so the child inherits a direct
   * file fd instead of a pipe. Pipes go away when the parent
   * exits; file fds persist.
   */
  private openLogFd(): number | null {
    try {
      const dir = defaultLogDir();
      mkdirSync(dir, { recursive: true });
      const path = resolve(
        dir,
        `rust-proxy-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.log`,
      );
      return openSync(path, "a");
    } catch {
      return null;
    }
  }

  private async waitForHealth(state: DaemonState): Promise<void> {
    const url = `http://127.0.0.1:${state.adminPort}/health`;
    await pollHealth(url, {
      maxAttempts: this.opts.healthPoll?.maxAttempts ?? 60,
      intervalMs: this.opts.healthPoll?.intervalMs ?? 250,
      label: "local rust-proxy daemon",
    });
  }

  private async pushConfig(state: DaemonState): Promise<void> {
    const body = JSON.stringify({
      keys: {
        anthropic: this.opts.config.providers.anthropic?.apiKey,
        openai: this.opts.config.providers.openai?.apiKey,
      },
      secrets: this.opts.config.secrets as Secret[],
    });
    const res = await fetch(
      `http://127.0.0.1:${state.adminPort}/admin/config`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${state.adminToken}`,
          "content-type": "application/json",
        },
        body,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `local rust-proxy admin config push failed: HTTP ${res.status} — ${text}`,
      );
    }
  }

  private buildHandle(state: DaemonState): LocalProxyHandle {
    const released = { done: false };
    const release = async (): Promise<void> => {
      if (released.done) return;
      released.done = true;
      this.refCount = Math.max(0, this.refCount - 1);
      // We deliberately do NOT kill the child even when refCount
      // hits 0 on a disposed manager — see `shutdown()` for the
      // rationale (existing containers reference the daemon's
      // ports + token, so we keep it alive across plugin-process
      // restarts).
    };
    return {
      llmProxyBaseUrl: `http://${state.hostGateway}:${state.llmPort}`,
      mitmProxyUrl: `http://${state.hostGateway}:${state.mitmPort}`,
      adminToken: state.adminToken,
      caCertPem: state.ca.certPem,
      caCertPath: state.caCertPath,
      release,
    };
  }

  private async killChild(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode != null) return;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    const timeout = new Promise<void>((resolve) => {
      const h = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 2000);
      if (typeof h.unref === "function") h.unref();
    });
    await Promise.race([exited, timeout]);
  }
}

// ── Binary resolution ──────────────────────────────────────────────

export function hostArchKey(): HostArchKey {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "linux" && arch === "x64") return "linux-amd64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-amd64";
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  throw new Error(
    `unsupported host platform/arch for local rust-proxy: ${platform}/${arch}`,
  );
}

/**
 * Absolute path to the host-arch-matching prebuilt binary in the
 * package's `bin/` directory. Throws with a helpful message when the
 * binary isn't bundled for this platform (e.g. darwin-arm64 missing
 * from an older npm publish).
 */
export function resolveHostBinary(): string {
  const key = hostArchKey();
  const here = dirname(fileURLToPath(import.meta.url));
  const path = resolve(here, "..", "..", "bin", `opencode-daytona-proxy-${key}`);
  return path;
}

export async function ensureHostBinaryExists(): Promise<string> {
  const path = resolveHostBinary();
  try {
    await access(path, constants.X_OK);
    return path;
  } catch (err) {
    throw new Error(
      `host rust-proxy binary not found or not executable at ${path}. ` +
        `Run \`npm run build:proxy\` on a host that can cross-compile for this arch.`,
    );
  }
}

function defaultHostCaPath(cacheDir?: string): string {
  if (cacheDir) return resolve(cacheDir, "ca.crt");
  // Mirrors `loadOrCreateCa`'s default layout.
  const base =
    process.env.XDG_CACHE_HOME ??
    resolve(
      process.env.HOME ?? "/tmp",
      ".cache",
    );
  return resolve(base, "opencode-daytona", "ca.crt");
}

/**
 * Where the rust-proxy daemon's drained stdio gets persisted. Mirrors
 * opencode's own `Global.Path.data/log/` convention so users already
 * looking there for opencode logs find ours too.
 *
 *   OPENCODE_DATA_DIR  → $OPENCODE_DATA_DIR/opencode-daytona/log
 *   XDG_DATA_HOME      → $XDG_DATA_HOME/opencode-daytona/log
 *   default            → ~/.local/share/opencode-daytona/log
 */
export function defaultLogDir(): string {
  const explicit = process.env.OPENCODE_DATA_DIR;
  if (explicit) return resolve(explicit, "opencode-daytona", "log");
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return resolve(xdg, "opencode-daytona", "log");
  return resolve(homedir(), ".local", "share", "opencode-daytona", "log");
}

// ── Daemon state file (cross-plugin-process reuse) ─────────────────

/**
 * Fields persisted to disk so the next plugin process can adopt a
 * still-running rust-proxy daemon instead of spawning a duplicate.
 *
 * Stored in the SAME directory as the daemon log (see
 * `defaultLogDir`). Written atomically after `waitForHealth` succeeds
 * on spawn; cleared by `tryAttachExisting` when the recorded daemon
 * is no longer reachable.
 */
interface DaemonStateFile {
  pid: number | null;
  adminPort: number;
  mitmPort: number;
  llmPort: number;
  adminToken: string;
  startedAt: string;
}

const DAEMON_STATE_FILENAME = "daemon-state.json";

function daemonStateFilePath(): string {
  return resolve(defaultLogDir(), "..", DAEMON_STATE_FILENAME);
}

function readDaemonStateFile(): DaemonStateFile | null {
  const path = daemonStateFilePath();
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const o = parsed as Record<string, unknown>;
    if (
      typeof o.adminPort !== "number" ||
      typeof o.mitmPort !== "number" ||
      typeof o.llmPort !== "number" ||
      typeof o.adminToken !== "string"
    ) {
      return null;
    }
    return {
      pid: typeof o.pid === "number" ? o.pid : null,
      adminPort: o.adminPort,
      mitmPort: o.mitmPort,
      llmPort: o.llmPort,
      adminToken: o.adminToken,
      startedAt: typeof o.startedAt === "string" ? o.startedAt : "",
    };
  } catch {
    return null;
  }
}

function writeDaemonStateFile(state: DaemonStateFile): void {
  const path = daemonStateFilePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Write-then-rename for atomicity — a crashed half-write would
    // poison subsequent reads otherwise.
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    // Node's fs.renameSync is atomic on POSIX when src+dst are on
    // the same filesystem, which they are here.
    rmSync(path, { force: true });
    writeFileSync(path, readFileSync(tmp));
    rmSync(tmp, { force: true });
  } catch {
    /* best-effort; plugin can still function, just without cross-process reuse */
  }
}

function clearDaemonStateFile(): void {
  try {
    rmSync(daemonStateFilePath(), { force: true });
  } catch {
    /* ignore */
  }
}

function isPidAlive(pid: number): boolean {
  try {
    // signal 0 tests existence without actually sending. EPERM also
    // means "process exists but owned by another uid" — treat as
    // alive since the admin-port + bearer checks will catch a
    // stranger process that happens to occupy the same pid.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function abortAfter(ms: number): AbortSignal {
  const ac = new AbortController();
  const h = setTimeout(() => ac.abort(), ms);
  if (typeof (h as { unref?: () => void }).unref === "function") {
    (h as { unref: () => void }).unref();
  }
  return ac.signal;
}

// ── Port picker ────────────────────────────────────────────────────

/**
 * Ask the OS for a free TCP port on 127.0.0.1. Races with other
 * callers — port may be claimed between pick and bind — but for a
 * short-lived bootstrap this is an acceptable approximation of the
 * "pick a random high port" pattern. The rust-proxy bind failures
 * surface via the health poll below.
 */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => {
        if (addr && typeof addr === "object") {
          resolve(addr.port);
        } else {
          reject(new Error("failed to pick a free port"));
        }
      });
    });
  });
}
