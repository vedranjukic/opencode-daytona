/**
 * OpenCode `experimental_workspace` adaptor: "daytona" type.
 *
 * Wires together the provider, proxy, sync, target forwarder, and runtime
 * initialization pieces into the four hooks (configure, create, remove,
 * target) that OpenCode calls.
 *
 * Worktree model (v1):
 *   - On git repos, `configure()` reserves a local worktree
 *     `{name, branch, directory}` and stamps it onto `WorkspaceInfo`.
 *   - `create()` materializes the worktree (`git worktree add`), overlays
 *     dirty+untracked files from cwd, seeds the sandbox from the
 *     worktree, then starts a PullDriver that carries sandbox changes
 *     back into the worktree (on-demand or continuous, per config).
 *   - `remove()` stops the driver, optionally runs one final pull, tears
 *     the sandbox down, and optionally removes the worktree. The worktree
 *     is retained by default so the user can `git merge` it.
 */

import type { WorkspaceAdaptor, WorkspaceInfo } from "@opencode-ai/plugin";
import { Buffer } from "node:buffer";
import type { DaytonaPluginConfig, Secret } from "./config.js";
import type { SandboxInstance, SandboxProvider } from "./providers/types.js";
import { ProxyManager, type ProxyEndpoints } from "./proxy/manager.js";
import {
  SignedUrlCache,
  TargetManager,
} from "./target/index.js";
import {
  getCurrentBranch,
  getDirtyAndUntracked,
  getOrigin,
  isGitRepo,
} from "./sync/git-sync.js";
import {
  createWorktree,
  makeWorktreeInfo,
  overlayDirty,
  removeWorktree,
  type WorktreeInfo,
} from "./sync/worktree.js";
import { buildFilterRules } from "./sync/ignore.js";
import { synthesizeGithubSecrets } from "./github-auth.js";
import { seedCode, type Transport } from "./sync/index.js";
import { pullOnce } from "./sync/pull-back.js";
import { createPullDriver, type PullDriver } from "./sync/pull-driver.js";
import { readGitConfig, seedSandboxGit } from "./sync/git-seed.js";
import {
  PendingRemovalsStore,
  type PendingRemoval,
} from "./pending-removals.js";
import { initWorkspace, OC_PORT, WORKSPACE_ROOT } from "./runtime/workspace-init.js";
import { startLocalProxy, TUNNEL_CLIENT_PORT } from "./runtime/proxy-bootstrap.js";

const SIGNED_URL_TTL_SECS = 3600; // 60 min
const REFRESH_SKEW_SECS = 300; // 5 min
const DEFAULT_HEALTH_ATTEMPTS = 60;
const DEFAULT_HEALTH_INTERVAL_MS = 1000;

export interface CreateDaytonaAdaptorOptions {
  config: DaytonaPluginConfig;
  provider: SandboxProvider;
  cwd: string;
  /** Test override for the target manager. */
  targetManager?: TargetManager;
  /** Test override for the proxy manager. */
  proxyManager?: ProxyManager;
  /**
   * Force a specific transport for code seeding. Defaults to "auto"
   * (native rsync → tar|ssh → SDK). Useful in tests to force the SDK
   * path when ssh isn't available.
   */
  seedTransport?: Transport;
  /**
   * Health poll settings applied in `create()`. Default 60 attempts @ 1s.
   * Set `maxAttempts: 0` to disable polling entirely (tests).
   */
  healthPoll?: { maxAttempts?: number; intervalMs?: number };
  /**
   * Skip the in-workspace Rust proxy bootstrap. Tests with
   * `FakeSandboxProvider` use this because nothing in the fake sandbox
   * actually listens on :9339. Production always runs it.
   */
  skipLocalProxy?: boolean;
  /**
   * Test hook — override the pull function used by the per-workspace
   * driver. Production leaves this undefined; tests inject a stub to
   * observe driver ticks without real ssh/rsync.
   */
  pullImpl?: (args: {
    sandbox: SandboxInstance;
    worktreeDirectory: string;
    remoteRoot: string;
  }) => Promise<void>;
  /**
   * Base directory for the pending-removals state store. Defaults to
   * opencode's data dir + "opencode-daytona". Override in tests so
   * state files don't leak between runs.
   */
  pendingRemovalsDir?: string;
}

interface WorkspaceExtra {
  workspaceID: string;
  /**
   * "worktree" when we created a local git worktree to act as the merge
   * staging area; "rsync-cwd" when the host cwd isn't a git repo (so
   * there's nothing to `git worktree add` off of) and we fall back to
   * shipping the cwd as-is.
   */
  seedStrategy: "worktree" | "rsync-cwd";
  /** Local worktree path — only populated when `seedStrategy === "worktree"`. */
  worktreeDirectory: string | null;
  /** Branch on the worktree — always `opencode/<slug>` when present. */
  worktreeBranch: string | null;
  /**
   * Branch the user was on at configure time. Captured so the sandbox
   * can `git clone --branch <sourceBranch>` at the commit origin
   * actually has, then `checkout -B opencode/<slug>` locally.
   */
  sourceBranch: string | null;
  /** Origin URL of the host cwd (if any). Needed by the clone path. */
  gitOrigin: string | null;
  snapshot: string;
  /** Populated in create(); null before then. */
  sandboxId: string | null;
  /** Populated in create(); null before. */
  proxyEndpoints?: ProxyEndpoints;
}

// ── Public builder ──────────────────────────────────────────────────

export interface DaytonaAdaptor extends WorkspaceAdaptor {
  /** Tear down every owned resource. Called by opencode on shutdown. */
  dispose: () => Promise<void>;
  /**
   * Materialize sandbox state into the local worktree right now,
   * bypassing any interval. Useful as an opencode slash-command wiring
   * point and as the on-demand entrypoint in on-demand sync mode.
   * Resolves a no-op when the workspace has no driver (non-git cwds or
   * a sandbox that hasn't been created yet).
   */
  pullFromSandbox: (info: WorkspaceInfo) => Promise<void>;
  /**
   * Wait for every in-flight background `remove()` operation to
   * settle. `remove()` is fire-and-forget (returns after kicking off
   * the teardown so opencode's TUI stays responsive); this surface
   * lets tests + external callers block until the real cleanup
   * actually completes. `dispose()` calls this internally with a
   * budget.
   */
  drainRemovals: () => Promise<void>;
}

export function createDaytonaAdaptor(
  opts: CreateDaytonaAdaptorOptions,
): DaytonaAdaptor {
  // Expand `secrets` with synthesized GitHub entries when a PAT is
  // configured. All downstream consumers (ProxyManager.pushConfig,
  // buildSandboxEnv, startLocalProxy) read from `cfg.secrets`, so this
  // single splice wires up env placeholder, tunnel routing, and MITM
  // injection in one shot. User-declared entries for the same domain
  // are preserved — the synthesizer skips domains they've claimed.
  const baseCfg = opts.config.daytona;
  const cfg: DaytonaPluginConfig["daytona"] = {
    ...baseCfg,
    secrets: [
      ...baseCfg.secrets,
      ...synthesizeGithubSecrets(baseCfg.git?.githubToken, baseCfg.secrets),
    ],
  };
  const provider = opts.provider;
  const targetMgr = opts.targetManager ?? new TargetManager();
  const proxyMgr =
    opts.proxyManager ?? new ProxyManager({ provider, config: cfg });
  // Persistent record of in-flight background removals. Lets us
  // resume an interrupted teardown on the next opencode start if
  // the process was killed mid-deletion.
  const pendingStore = new PendingRemovalsStore(opts.pendingRemovalsDir);

  // One driver per live workspace. Keyed by WorkspaceInfo.id so the
  // exported `pullFromSandbox(info)` can find the right one.
  const drivers = new Map<string, PullDriver>();
  // In-flight rehydration promises, keyed by workspace id. Guards
  // against concurrent `target()` calls both trying to spin up a
  // driver for the same workspace after opencode restarts.
  const rehydrations = new Map<string, Promise<void>>();
  // In-flight remove() promises, keyed by workspace id. Opencode's TUI
  // fires multiple DELETE /experimental/workspace/<id> requests if
  // it thinks the first is taking too long (observed in logs: 5 in
  // ~20s). Without dedup, each call would do its own pull + stop +
  // sandbox.delete(), compounding the slowness. First call wins,
  // subsequent calls await its promise.
  const removals = new Map<string, Promise<void>>();

  /**
   * Attach a driver to a worktree-backed workspace if one isn't
   * already live for it. Used in two places:
   *
   *   - at the end of `createImpl`, on the fresh sandbox instance;
   *   - lazily from `target()` after an opencode restart, where the
   *     drivers map is empty but the workspace + sandbox still exist.
   *
   * No-op when the workspace isn't worktree-backed (non-git cwds), or
   * when a driver is already attached.
   */
  function attachDriver(info: WorkspaceInfo, sandbox: SandboxInstance): void {
    if (drivers.has(info.id)) return;
    const extra = info.extra as WorkspaceExtra | null;
    if (!extra || extra.seedStrategy !== "worktree" || !extra.worktreeDirectory) {
      return;
    }
    const worktreeDirectory = extra.worktreeDirectory;
    const root = cfg.workspace.root ?? WORKSPACE_ROOT;
    const seedTransport = opts.seedTransport ?? "auto";
    const driver = createPullDriver({
      mode: cfg.worktree.syncMode,
      intervalMs: cfg.worktree.syncIntervalMs,
      pull: async () => {
        const impl =
          opts.pullImpl ??
          ((p) =>
            pullOnce({
              sandbox: p.sandbox,
              remoteRoot: p.remoteRoot,
              worktreeDirectory: p.worktreeDirectory,
              ignore: cfg.sync,
              transport: seedTransport,
            }));
        await impl({ sandbox, remoteRoot: root, worktreeDirectory });
      },
    });
    drivers.set(info.id, driver);
    driver.start();
  }

  /**
   * On startup, resume any deletions that were in flight when the
   * previous opencode process exited. Each pending-removal file on
   * disk corresponds to a sandbox we'd begun tearing down; we
   * attempt `sandbox.delete()` (with optional worktree removal) for
   * each one and clear the state file on success.
   *
   * Runs in the background — it must not block plugin initialization.
   * Failures are logged but never throw; each entry is retried on
   * the next startup.
   */
  async function resumePendingRemovals(): Promise<void> {
    const entries = pendingStore.list();
    if (entries.length === 0) return;
    // eslint-disable-next-line no-console
    console.error(
      `[opencode-daytona] resuming ${entries.length} orphan sandbox deletion(s) from previous session`,
    );
    await Promise.all(entries.map((entry) => resumeOne(entry)));
  }

  async function resumeOne(entry: PendingRemoval): Promise<void> {
    try {
      await provider.initialize();
      try {
        const sbx = await provider.get(entry.sandboxId);
        await sbx.delete();
      } catch {
        // Sandbox may already be gone (deleted from Daytona UI, or
        // the earlier remove() actually succeeded and only the
        // state-file cleanup was skipped). Treat as success.
      }
      if (
        entry.removeWorktree &&
        entry.worktreeDirectory &&
        entry.worktreeBranch &&
        entry.cwd
      ) {
        try {
          removeWorktree(entry.cwd, {
            name: entry.workspaceId,
            branch: entry.worktreeBranch,
            directory: entry.worktreeDirectory,
          });
        } catch {
          /* best-effort */
        }
      }
      pendingStore.forget(entry.workspaceId);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[opencode-daytona] failed to resume removal for ${entry.workspaceId}:`,
        err instanceof Error ? err.message : err,
      );
      // Leave the state file; next start will retry.
    }
  }

  // Kick off orphan-cleanup without blocking plugin initialization.
  // Errors are internally logged; there's nothing a caller could do
  // with a rejection at this level.
  void resumePendingRemovals();

  /**
   * Lazy driver attachment for opencode-restart recovery.
   *
   * When opencode restarts, our in-process `drivers` map is empty but
   * the workspace record still lives in opencode's db and the Daytona
   * sandbox still exists. The first time the user opens the
   * workspace, opencode calls `target()` — we hook into that here and
   * spin up a fresh driver so continuous sync resumes without a
   * `remove` + `create` cycle.
   */
  async function ensureDriverForWorkspace(info: WorkspaceInfo): Promise<void> {
    if (drivers.has(info.id)) return;
    const extra = info.extra as WorkspaceExtra | null;
    if (!extra || extra.seedStrategy !== "worktree") return;

    const pending = rehydrations.get(info.id);
    if (pending) {
      await pending;
      return;
    }
    const p = (async () => {
      try {
        const sandboxId = await resolveSandboxId(info, provider);
        if (!sandboxId) return;
        const sandbox = await provider.get(sandboxId);
        // Refresh to avoid trying to ssh into a stopped sandbox on
        // the very first tick. The TargetManager's SignedUrlCache
        // already auto-starts on its own, but `target()` hasn't
        // necessarily triggered a sign yet at this point.
        await sandbox.refreshState().catch(() => {
          /* provider may not support it; ignore */
        });
        if (sandbox.state === "stopped") {
          await sandbox.start().catch(() => {
            /* first pull will retry */
          });
        }
        attachDriver(info, sandbox);
      } finally {
        rehydrations.delete(info.id);
      }
    })();
    rehydrations.set(info.id, p);
    await p;
  }

  const adaptor: WorkspaceAdaptor = {
    name: "Daytona",
    description: "Create a Daytona sandbox workspace",
    configure: (info) => configureImpl(info, opts.cwd, cfg),
    create: async (info) => {
      await provider.initialize();
      await createImpl({
        info,
        cwd: opts.cwd,
        config: cfg,
        provider,
        proxyMgr,
        targetMgr,
        attachDriver,
        seedTransport: opts.seedTransport ?? "auto",
        healthPoll: {
          maxAttempts:
            opts.healthPoll?.maxAttempts ?? DEFAULT_HEALTH_ATTEMPTS,
          intervalMs:
            opts.healthPoll?.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS,
        },
        skipLocalProxy: opts.skipLocalProxy ?? false,
      });
    },
    remove: async (info) => {
      // Fire-and-forget: the TUI gets an immediate ack, actual teardown
      // (final pull, driver stop, sandbox.delete, optional worktree
      // removal) runs in the background. This keeps the TUI responsive
      // no matter how slow/flaky the sandbox connection is AND makes
      // the aggressive DELETE retry behavior harmless — the first call
      // wins, retries coalesce on the same in-flight promise.
      //
      // Errors bubble to console.error (opencode's log) since we have
      // no way to surface them through the already-resolved `remove`
      // promise. `dispose()` awaits any pending removals so plugin
      // shutdown doesn't orphan sandboxes mid-teardown.
      //
      // Recovery: the pending-removals state file is written
      // synchronously BEFORE we return from `remove()`, so even if
      // the process is force-killed in the next microtask the next
      // startup will resume this deletion.
      const existing = removals.get(info.id);
      if (existing) return; // Dedup: already running.

      // Persist the pending-removal record synchronously so a crash
      // right after remove() returns still leaves a restart hint on
      // disk. `resolveSandboxId` is async, but for records authored
      // via a live create() the id is already in `extra.sandboxId`.
      const extra = info.extra as WorkspaceExtra | null;
      const sandboxId =
        extra?.sandboxId ??
        (await resolveSandboxId(info, provider).catch(() => null));
      if (sandboxId) {
        try {
          pendingStore.record({
            workspaceId: info.id,
            sandboxId,
            worktreeDirectory: extra?.worktreeDirectory ?? null,
            worktreeBranch: extra?.worktreeBranch ?? null,
            cwd: extra?.seedStrategy === "worktree" ? opts.cwd : null,
            removeWorktree: cfg.worktree.removeOnWorkspaceRemove,
            kickedAt: Date.now(),
            schema: 1,
          });
        } catch (err) {
          // State-file write is best-effort; don't block the delete.
          // eslint-disable-next-line no-console
          console.error(
            `[opencode-daytona] failed to record pending removal for ${info.id}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }

      const p = removeImpl({
        info,
        cwd: opts.cwd,
        config: cfg,
        provider,
        targetMgr,
        drivers,
      })
        .then((sandboxGone) => {
          if (sandboxGone) {
            pendingStore.forget(info.id);
          } else {
            // eslint-disable-next-line no-console
            console.error(
              `[opencode-daytona] background remove() for ${info.id} did not confirm sandbox deletion; state file retained for retry on next startup`,
            );
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.error(
            `[opencode-daytona] background remove() failed for ${info.id}: ${msg}`,
          );
          // Leave the pending-removal file in place so the next
          // startup can retry the teardown.
        })
        .finally(() => {
          removals.delete(info.id);
        });
      removals.set(info.id, p);
      // Intentionally do NOT await `p` — caller returns immediately.
    },
    target: async (info) => {
      const result = await targetImpl({ info, provider, targetMgr });
      // Opencode-restart recovery: kick off driver rehydration in the
      // background so the target() call doesn't block on sandbox
      // state refresh. The first tick happens on the driver's own
      // schedule; any error there is swallowed by onError.
      ensureDriverForWorkspace(info).catch((err) => {
        // Log but never propagate — target() must return a URL.
        // eslint-disable-next-line no-console
        console.error(
          `[opencode-daytona] driver rehydration failed for ${info.id}:`,
          err instanceof Error ? err.message : err,
        );
      });
      return result;
    },
  };

  return Object.assign(adaptor, {
    dispose: async () => {
      // Let any background remove()s finish (or hit their own
      // internal budgets) so we don't leave sandboxes half-torn-down.
      // Capped so a hung deletion can't stall plugin shutdown
      // indefinitely. 30s is generous — each individual remove is
      // already budgeted at ~10s internally, so this mostly only
      // matters when several were kicked off concurrently.
      const DISPOSE_REMOVAL_BUDGET_MS = 30_000;
      if (removals.size > 0) {
        await raceWithTimeout(
          Promise.all([...removals.values()]).then(() => undefined),
          DISPOSE_REMOVAL_BUDGET_MS,
        );
      }
      await Promise.all([...drivers.values()].map((d) => d.stop()));
      drivers.clear();
      await targetMgr.shutdown();
      await proxyMgr.shutdown();
    },
    pullFromSandbox: async (info: WorkspaceInfo) => {
      const driver = drivers.get(info.id);
      if (!driver) return;
      await driver.pullNow();
    },
    drainRemovals: async () => {
      if (removals.size === 0) return;
      // settle all; swallow per-promise errors (they're already
      // logged via `remove()`'s catch handler).
      await Promise.all(
        [...removals.values()].map((p) => p.catch(() => undefined)),
      );
    },
  });
}

// ── Hook implementations ────────────────────────────────────────────

async function configureImpl(
  info: WorkspaceInfo,
  cwd: string,
  cfg: DaytonaPluginConfig["daytona"],
): Promise<WorkspaceInfo> {
  const isGit = isGitRepo(cwd);
  const branch = isGit ? getCurrentBranch(cwd) : null;
  const origin = isGit ? getOrigin(cwd) : null;

  if (!isGit) {
    const extra: WorkspaceExtra = {
      workspaceID: info.id,
      seedStrategy: "rsync-cwd",
      worktreeDirectory: null,
      worktreeBranch: null,
      sourceBranch: null,
      gitOrigin: null,
      snapshot: cfg.workspace.snapshot,
      sandboxId: null,
    };
    return {
      ...info,
      name: info.name || defaultWorkspaceName(info.id, branch),
      branch: null,
      directory: null,
      extra,
    };
  }

  // Reserve a worktree slot on the host — no filesystem side effects
  // yet (mkdir of the parent is idempotent; the worktree itself is
  // created in createImpl). `makeWorktreeInfo` picks a unique slug
  // + branch + directory for this workspace. Uses the opencode
  // projectID as a sibling-isolation key, matching opencode's own
  // local-worktree layout.
  const wt = makeWorktreeInfo({
    cwd,
    projectID: info.projectID,
    name: info.name || undefined,
    rootOverride: cfg.worktree.root,
  });

  const extra: WorkspaceExtra = {
    workspaceID: info.id,
    seedStrategy: "worktree",
    worktreeDirectory: wt.directory,
    worktreeBranch: wt.branch,
    // Branch the user was on at configure time. The worktree itself is
    // on a fresh `opencode/<slug>` branch forked off HEAD of this one,
    // so the two commits match — which is exactly what the clone
    // probe in `seedSandboxGit` relies on.
    sourceBranch: branch,
    gitOrigin: origin,
    snapshot: cfg.workspace.snapshot,
    sandboxId: null,
  };
  return {
    ...info,
    name: info.name || wt.name,
    // The worktree branch is what `opencode` displays and what we'll
    // ultimately merge from. `getCurrentBranch(cwd)` (the branch the
    // user was on) is preserved implicitly because the worktree is
    // forked off HEAD.
    branch: wt.branch,
    // Directory is local to the host — opencode uses this as the
    // "this is where the workspace lives on disk" hint. It also means
    // the user can open the worktree in their editor independently
    // of the sandbox.
    directory: wt.directory,
    extra,
  };
}

async function createImpl(args: {
  info: WorkspaceInfo;
  cwd: string;
  config: DaytonaPluginConfig["daytona"];
  provider: SandboxProvider;
  proxyMgr: ProxyManager;
  targetMgr: TargetManager;
  /**
   * Shared driver attachment helper, injected so `createImpl` and the
   * opencode-restart-recovery `target()` path build drivers the same
   * way.
   */
  attachDriver: (info: WorkspaceInfo, sandbox: SandboxInstance) => void;
  seedTransport: Transport;
  healthPoll: { maxAttempts: number; intervalMs: number };
  skipLocalProxy: boolean;
}): Promise<void> {
  const extra = args.info.extra as WorkspaceExtra;
  if (!extra || !extra.workspaceID) {
    throw new Error("adaptor.create called before configure()");
  }

  // 0. Materialize the local worktree + overlay dirty files.
  //    Idempotent-ish: if the worktree dir already exists (e.g. user
  //    manually rm-d the sandbox and is retrying), createWorktree will
  //    fail loudly — caller should `remove()` first. Overlay is always
  //    run so `git status` inside the worktree matches cwd at this point.
  let sourceRoot: string;
  if (extra.seedStrategy === "worktree" && extra.worktreeDirectory && extra.worktreeBranch) {
    const info: WorktreeInfo = {
      name: extra.workspaceID,
      branch: extra.worktreeBranch,
      directory: extra.worktreeDirectory,
    };
    createWorktree(args.cwd, info);
    const rules = buildFilterRules(args.config.sync);
    const dirty = getDirtyAndUntracked(args.cwd).filter((p) =>
      rules.shouldInclude(p),
    );
    overlayDirty({
      cwd: args.cwd,
      directory: extra.worktreeDirectory,
      files: dirty,
    });
    sourceRoot = extra.worktreeDirectory;
  } else {
    sourceRoot = args.cwd;
  }

  // 1. Ensure the shared proxy sandbox.
  const proxy = await args.proxyMgr.ensureRunning();

  // 2. Provision the workspace sandbox with proxy-routed env vars.
  const env = buildSandboxEnv({
    workspaceId: extra.workspaceID,
    config: args.config,
    proxy,
  });
  const sandbox = await args.provider.create({
    snapshot: extra.snapshot,
    envVars: env,
    labels: {
      role: "workspace",
      "workspace.id": extra.workspaceID,
      "managed-by": "opencode-daytona",
    },
    // Auto-stop after idle so an abandoned session doesn't burn
    // credits forever. The SignedUrlCache / TargetManager on the host
    // auto-starts the sandbox again the next time `target()` is
    // called, so a stopped sandbox is transparently revived on next
    // use. Default is `daytona.workspace.autoStopMinutes` (60min);
    // 0 disables auto-stop entirely. `?? 60` defensively covers
    // fixture configs built without going through `loadConfig`.
    autoStopInterval: args.config.workspace.autoStopMinutes ?? 60,
    // Auto-archive at the Daytona-imposed max (0 = longest allowed
    // on the user's plan, typically 7 days). Archived sandboxes
    // can't be ssh'd into without manual unarchive, so we push this
    // as far out as the SDK permits by default.
    autoArchiveInterval: args.config.workspace.autoArchiveMinutes ?? 0,
  });
  extra.sandboxId = sandbox.id;
  extra.proxyEndpoints = proxy;

  const root = args.config.workspace.root ?? WORKSPACE_ROOT;

  // 3. Ensure the workspace root exists and is writable by whatever user
  //    `executeCommand` runs as. Some Daytona snapshots (e.g.
  //    `apex-default:*`) boot with a non-root default user that can't
  //    create top-level dirs like `/workspace`, which breaks SDK file
  //    uploads and the `mkdir -p <root>/.git` step in `initWorkspace`.
  //    Try the unprivileged mkdir first; if that fails, escalate via
  //    `sudo -n`. All failures are swallowed so snapshots where this is
  //    a no-op don't trip on it.
  await sandbox.process.executeCommand(
    `sh -c 'mkdir -p ${root} 2>/dev/null ` +
      `|| sudo -n mkdir -p ${root}; ` +
      `sudo -n chown -R "$(id -u)":"$(id -g)" ${root} 2>/dev/null ` +
      `|| chmod -R u+rwx ${root} 2>/dev/null || true'`,
  );

  // 4. Upload the CA cert into the user-writable path so anything in the
  //    sandbox (including the local Rust proxy) can trust MITM'd TLS.
  //    `initWorkspace` later also copies it into the system trust store
  //    on a best-effort basis.
  await sandbox.fs.uploadFile(Buffer.from(proxy.caCertPem, "utf8"), proxy.caCertPath);

  // 5. Start the in-workspace Rust proxy in tunnel-client mode. It
  //    filters outbound HTTPS locally: secret-domain requests are
  //    routed through the shared proxy's WS tunnel (where real secrets
  //    get injected), everything else (npm, crates.io, etc.) bypasses
  //    straight to the internet.
  if (!args.skipLocalProxy) {
    const secretDomains = args.config.secrets.map((s) => s.domain);
    await startLocalProxy({
      sandbox,
      secretDomains,
      tunnelWsUrl: proxy.tunnelWsUrl,
      healthPoll: args.healthPoll.maxAttempts > 0
        ? { maxAttempts: 30, intervalMs: 500 }
        : { maxAttempts: 0 },
    });
  }

  // 6. Set up a real git repo inside the sandbox (so `git status` etc
  //    work for the agent). Runs BEFORE seedCode so the subsequent
  //    rsync (which excludes `.git/`) doesn't clobber what we just
  //    bootstrapped. Skipped for non-git cwds and when configured to
  //    `seedGit: "none"`.
  if (extra.seedStrategy === "worktree" && extra.worktreeDirectory && extra.worktreeBranch) {
    await seedSandboxGit({
      sandbox,
      ssh: null,
      worktreeDirectory: extra.worktreeDirectory,
      worktreeBranch: extra.worktreeBranch,
      sourceBranch: extra.sourceBranch,
      remoteRoot: root,
      origin: extra.gitOrigin,
      mode: args.config.worktree.seedGit,
      authorName: readGitConfig("user.name"),
      authorEmail: readGitConfig("user.email"),
    });
  }

  // 7. Seed code from `sourceRoot` — either the freshly-created worktree
  //    (which already holds HEAD + dirty overlay) or, for non-git cwds,
  //    the cwd itself. seedCode's ignore ruleset strips `.git/` so the
  //    sandbox never sees the worktree's stub pointer file.
  await seedCode({
    sourceRoot,
    sandbox,
    ignore: args.config.sync,
    remoteRoot: root,
    transport: args.seedTransport,
  });

  // 8. Stand the loopback forwarder up so we have a stable URL to poll.
  //    `target()` later will short-circuit to the same entry.
  const loopbackUrl = await args.targetMgr.forWorkspace(args.info.id, () =>
    makeWorkspaceCache(args.provider, sandbox.id),
  );

  // 9. Init supervisor, poll health through the loopback.
  await initWorkspace({
    sandbox,
    workspaceID: extra.workspaceID,
    projectID: args.info.projectID,
    caCertPem: proxy.caCertPem,
    caCertPath: proxy.caCertPath,
    healthUrl: args.healthPoll.maxAttempts > 0 ? loopbackUrl : undefined,
    maxHealthAttempts: args.healthPoll.maxAttempts,
    healthIntervalMs: args.healthPoll.intervalMs,
    workspaceRoot: root,
  });

  // 10. Wire the pull driver via the shared `attachDriver` helper —
  //     same path `target()` uses on opencode-restart recovery. Only
  //     meaningful for worktree-backed workspaces; non-git cwds have
  //     nowhere coherent to pull back into.
  args.attachDriver(args.info, sandbox);
}

function makeWorkspaceCache(
  provider: SandboxProvider,
  sandboxId: string,
): SignedUrlCache {
  return new SignedUrlCache({
    sign: async () => {
      const sbx = await provider.get(sandboxId);
      if (sbx.state === "stopped") await sbx.start();
      const { url } = await sbx.getSignedPreviewUrl(OC_PORT, SIGNED_URL_TTL_SECS);
      return { url, expiresAt: Date.now() + SIGNED_URL_TTL_SECS * 1000 };
    },
    ttlSecs: SIGNED_URL_TTL_SECS,
    refreshSkewSecs: REFRESH_SKEW_SECS,
  });
}

/**
 * Return value: `true` when the Daytona sandbox was confirmed gone
 * (either this call deleted it or it was already absent). `false`
 * when we tried to delete but the provider rejected — the pending-
 * removals state file is kept in that case so the next startup
 * retries. Non-fatal sub-steps (final pull, worktree cleanup) never
 * flip this to `false`; they're best-effort.
 */
async function removeImpl(args: {
  info: WorkspaceInfo;
  cwd: string;
  config: DaytonaPluginConfig["daytona"];
  provider: SandboxProvider;
  targetMgr: TargetManager;
  drivers: Map<string, PullDriver>;
}): Promise<boolean> {
  const extra = args.info.extra as WorkspaceExtra | null;
  const driver = args.drivers.get(args.info.id);

  // Order matters: pullNow FIRST (coalesces with any in-flight
  // continuous-mode tick), then stop() cancels the timer and awaits any
  // outstanding pull. Doing `stop()` first would latch the driver into
  // a "stopped" state that makes `pullNow()` a no-op.
  //
  // Budget: opencode's TUI retries DELETE aggressively (~5s between
  // retries) if we take too long. rsync's own `--timeout=60` is far
  // more than the TUI tolerates. Cap the final pull at
  // FINAL_PULL_TIMEOUT_MS so a slow/flaky network can't stall the
  // whole delete. Anything still in-flight past that point is
  // abandoned — we'd rather lose a tick's worth of sync than leave
  // the sandbox undeleted. The worktree already has everything that
  // successfully synced during the session.
  const FINAL_PULL_TIMEOUT_MS = 10_000;
  if (
    driver &&
    args.config.worktree.autoPullOnRemove &&
    extra?.seedStrategy === "worktree"
  ) {
    await raceWithTimeout(driver.pullNow(), FINAL_PULL_TIMEOUT_MS);
  }
  // stop() awaits any lingering pull. Same cap — a pull that's still
  // hanging past the budget gets abandoned and the process moves on.
  if (driver) {
    await raceWithTimeout(driver.stop(), FINAL_PULL_TIMEOUT_MS);
  }
  args.drivers.delete(args.info.id);

  await args.targetMgr.stop(args.info.id);

  // Sandbox deletion outcome drives whether we clear the pending-
  // removal state file:
  //   - success OR "already gone" → sandbox is confirmed absent,
  //     return true, caller clears the state file.
  //   - delete attempt rejected (Daytona 5xx, auth, network, …) →
  //     return false so the state file survives and the next
  //     startup retries.
  const sandboxId = await resolveSandboxId(args.info, args.provider);
  let sandboxGone = true;
  if (sandboxId) {
    try {
      const sbx = await args.provider.get(sandboxId);
      // If the sandbox is already gone from the provider's view,
      // `get` may 404 / throw; that's success from our POV.
      await sbx.delete();
    } catch (err) {
      // Distinguish "already gone" from "failed to delete" by
      // probing the provider's list one more time.
      try {
        const all = await args.provider.list();
        sandboxGone = !all.some((s) => s.id === sandboxId);
      } catch {
        sandboxGone = false;
      }
      if (!sandboxGone) {
        // eslint-disable-next-line no-console
        console.error(
          `[opencode-daytona] sandbox.delete(${sandboxId}) failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  // Optionally tear down the worktree. Default is to leave it in place
  // so the user has a git-native surface to merge from.
  if (
    args.config.worktree.removeOnWorkspaceRemove &&
    extra?.seedStrategy === "worktree" &&
    extra.worktreeDirectory &&
    extra.worktreeBranch
  ) {
    try {
      removeWorktree(args.cwd, {
        name: extra.workspaceID,
        branch: extra.worktreeBranch,
        directory: extra.worktreeDirectory,
      });
    } catch {
      /* worktree cleanup is best-effort */
    }
  }

  return sandboxGone;
}

async function targetImpl(args: {
  info: WorkspaceInfo;
  provider: SandboxProvider;
  targetMgr: TargetManager;
}): Promise<
  | { type: "remote"; url: string; headers?: Record<string, string> }
  | { type: "local"; directory: string }
> {
  const sandboxId = await resolveSandboxId(args.info, args.provider);
  if (!sandboxId) {
    throw new Error(`adaptor.target called before create() for ${args.info.id}`);
  }
  const url = await args.targetMgr.forWorkspace(args.info.id, () =>
    makeWorkspaceCache(args.provider, sandboxId),
  );
  return { type: "remote", url };
}

/**
 * Resolve the Daytona sandbox id that corresponds to an opencode
 * workspace. Opencode persists what `configure()` returns but does NOT
 * re-persist the object we mutate during `create()`, so the
 * `extra.sandboxId` field is reliably populated only within the same
 * JS call-chain as `create()`. For `target()` / `remove()` coming from
 * a later request the adaptor needs to rediscover the sandbox by
 * looking it up by its `workspace.id` label (set in createImpl).
 */
async function resolveSandboxId(
  info: WorkspaceInfo,
  provider: SandboxProvider,
): Promise<string | null> {
  const extra = info.extra as WorkspaceExtra | null;
  if (extra?.sandboxId) return extra.sandboxId;

  try {
    await provider.initialize();
    const sandboxes = await provider.list();
    const match = sandboxes.find(
      (s) =>
        s.labels?.["managed-by"] === "opencode-daytona" &&
        s.labels?.role === "workspace" &&
        s.labels?.["workspace.id"] === info.id,
    );
    if (match) {
      if (extra) extra.sandboxId = match.id; // cache for same-process reuse
      return match.id;
    }
  } catch {
    /* provider listing failed — fall through to null */
  }
  return null;
}

// ── Env construction (tested in unit tests) ─────────────────────────

export interface BuildEnvParams {
  workspaceId: string;
  config: DaytonaPluginConfig["daytona"];
  proxy: {
    llmProxyUrl: string;
    /** Bearer token the local LLM proxy uses to authenticate requests. */
    adminToken: string;
    caCertPath: string;
  };
  /** Override the local proxy's listen port (tests). Defaults to 9339. */
  localProxyPort?: number;
}

export function buildSandboxEnv(p: BuildEnvParams): Record<string, string> {
  const llmBase = p.proxy.llmProxyUrl.replace(/\/$/, "");
  const localProxyPort = p.localProxyPort ?? TUNNEL_CLIENT_PORT;
  const localProxyUrl = `http://127.0.0.1:${localProxyPort}`;
  const env: Record<string, string> = {
    OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
    OPENCODE_WORKSPACE_ID: p.workspaceId,
    // All HTTPS from the workspace goes through the local Rust proxy.
    // It filters by secret-domain: hits on `secrets[].domain` are
    // tunneled to the shared proxy (where real secrets get injected);
    // everything else bypasses direct to the internet.
    HTTPS_PROXY: localProxyUrl,
    HTTP_PROXY: localProxyUrl,
    NO_PROXY: "localhost,127.0.0.1,0.0.0.0,::1",
    NODE_EXTRA_CA_CERTS: p.proxy.caCertPath,
  };

  // LLM provider routing: anthropic/openai SDKs send their API key as
  // the placeholder value; the SHARED proxy's `/llm-proxy/*` route
  // checks it matches `PROXY_AUTH_TOKEN` (our adminToken) and then
  // swaps in the real key server-side.
  //
  // The `/v1` suffix is mandatory: opencode's providers use the AI SDK
  // (`@ai-sdk/anthropic`, `@ai-sdk/openai`) which hits the baseURL with
  // relative paths like `/messages` and `/chat/completions` — i.e. the
  // baseURL *must* already include the API version segment. Without it,
  // the rust proxy would forward `/messages` to `api.anthropic.com`
  // which 404s on Cloudflare ("404 page not found").
  if (p.config.providers.anthropic) {
    env.ANTHROPIC_BASE_URL = `${llmBase}/llm-proxy/anthropic/v1`;
    env.ANTHROPIC_API_KEY = p.proxy.adminToken;
  }
  if (p.config.providers.openai) {
    env.OPENAI_BASE_URL = `${llmBase}/llm-proxy/openai/v1`;
    env.OPENAI_API_KEY = p.proxy.adminToken;
  }

  // Placeholders for configured secrets so SDKs can initialize. The real
  // values never leave the shared proxy sandbox — the MITM layer injects
  // them into outbound requests at TLS-termination time.
  for (const secret of p.config.secrets) {
    if (!(secret.name in env)) env[secret.name] = placeholderSecret(secret);
  }

  return env;
}

function placeholderSecret(secret: Secret): string {
  return `opencode-daytona-placeholder-${secret.name}`;
}

function defaultWorkspaceName(id: string, branch: string | null): string {
  const tail = id.split("-").slice(-1)[0]?.slice(0, 6) ?? "wk";
  return branch ? `${branch}-${tail}` : `workspace-${tail}`;
}

/**
 * Await `task` but bail out after `ms`, swallowing any rejection
 * from the task. Crucially clears the timer once resolved so the
 * Node event loop can exit cleanly (a bare `Promise.race` with an
 * unclear setTimeout would keep the process alive past resolution).
 */
async function raceWithTimeout<T>(task: Promise<T>, ms: number): Promise<void> {
  let handle: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
    // `unref` to be doubly sure a forgotten race can't hold the
    // process alive in a one-shot script context.
    if (typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
  });
  try {
    await Promise.race([task.then(() => undefined).catch(() => undefined), timeout]);
  } finally {
    if (handle) clearTimeout(handle);
  }
}
