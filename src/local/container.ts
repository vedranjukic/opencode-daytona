/**
 * OpenCode `experimental_workspace` adaptor — "container" type.
 *
 * Registers a single workspace type whose `create()` spins up a
 * local container (Docker or Apple Container — chosen internally by
 * `cfg.container.runtime`), bind-mounts the user's worktree at
 * `cfg.container.workspaceRoot`, and routes the container's LLM +
 * secret traffic through the host-side rust-proxy daemon.
 *
 * Differences vs the Daytona adaptor:
 *   - No rsync / pull-driver: the worktree IS the container's view of
 *     its source, so edits made by the agent appear on the host
 *     filesystem instantly.
 *   - No shared-proxy sandbox: a single `LocalProxyDaemon` process on
 *     the host speaks MITM + LLM reverse-proxy + admin, all on
 *     loopback. Containers reach it via the runtime-specific
 *     host-gateway hostname (e.g. `host.docker.internal`).
 *   - `target()` returns the container's published loopback URL —
 *     no signed-URL cache, no loopback forwarder.
 */

import type { WorkspaceAdaptor, WorkspaceInfo } from "@opencode-ai/plugin";
import type { DaytonaPluginConfig, ContainerSection } from "../config.js";
import {
  getCurrentBranch,
  getOrigin,
  isGitRepo,
  getDirtyAndUntracked,
} from "../sync/git-sync.js";
import {
  createWorktree,
  makeWorktreeInfo,
  overlayDirty,
  removeWorktree,
  type WorktreeInfo,
} from "../sync/worktree.js";
import { buildFilterRules } from "../sync/ignore.js";
import { synthesizeGithubSecrets } from "../github-auth.js";
import { buildWorkspaceEnv, defaultWorkspaceName } from "../env.js";
import { LocalProxyDaemon, type LocalProxyHandle } from "./proxy-daemon.js";
import { clientHostForBindAddress } from "./client-host.js";
import { pollHealth } from "../runtime/shell.js";
import { OC_PORT } from "../runtime/workspace-init.js";

// ── Runtime abstraction ─────────────────────────────────────────────

export type ContainerRuntimeKind = "docker" | "apple-container";

export interface ContainerMountSpec {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

export interface ContainerCreateOpts {
  image: string;
  name: string;
  envVars: Record<string, string>;
  mounts: ContainerMountSpec[];
  publishPorts: Array<{ hostIp?: string; hostPort: number; containerPort: number }>;
  labels: Record<string, string>;
  /**
   * Extra `--add-host` entries. The container adaptor wires
   * `host.docker.internal:<gateway>` in automatically — this is for
   * user-supplied overrides.
   */
  addHosts?: Array<{ name: string; ip: string }>;
  /** Working directory inside the container for the entrypoint. */
  workdir?: string;
}

export interface ContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  state: "running" | "stopped" | "gone";
  /**
   * Host-side port assignments discovered at create time. Used by
   * `target()` to return the opencode-serve URL — container ports
   * aren't necessarily the same as host ports when the runtime
   * remaps.
   */
  readonly publishedPorts: Record<number, { hostIp: string; hostPort: number }>;
  start(): Promise<void>;
  stop(): Promise<void>;
  delete(): Promise<void>;
  exec(cmd: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface ContainerRuntime {
  readonly kind: ContainerRuntimeKind;
  /**
   * Hostname/IP containers should use to reach the host's loopback.
   * Docker returns `"host.docker.internal"`; Apple Container resolves
   * the bridge gateway on first call and caches it.
   */
  hostGatewayForContainer(): Promise<string>;
  create(opts: ContainerCreateOpts): Promise<ContainerInstance>;
  get(id: string): Promise<ContainerInstance>;
  list(): Promise<ContainerInstance[]>;
}

// ── Runtime dispatch ───────────────────────────────────────────────

/**
 * Resolve a concrete runtime implementation from config. `"auto"`
 * prefers Apple Container on darwin when the CLI is available,
 * otherwise falls back to Docker.
 *
 * Test hooks (`testOverrides.docker` / `.apple`) let integration
 * suites inject fakes without touching `child_process`.
 */
export async function pickRuntime(
  cfg: ContainerSection,
  testOverrides?: {
    docker?: () => ContainerRuntime;
    apple?: () => ContainerRuntime;
    hasCli?: (name: string) => Promise<boolean>;
  },
): Promise<ContainerRuntime> {
  const choice = cfg.runtime;
  const mkDocker = testOverrides?.docker ?? (() => {
    throw new Error(
      "DockerRuntime dynamic loader not injected — did pickRuntime forget to import?",
    );
  });
  const mkApple = testOverrides?.apple ?? (() => {
    throw new Error(
      "AppleContainerRuntime dynamic loader not injected — did pickRuntime forget to import?",
    );
  });
  const hasCli = testOverrides?.hasCli ?? checkCli;

  if (choice === "docker") {
    if (testOverrides?.docker) return testOverrides.docker();
    const { DockerRuntime } = await import("./docker.js");
    return new DockerRuntime();
  }
  if (choice === "apple-container") {
    if (testOverrides?.apple) return testOverrides.apple();
    const { AppleContainerRuntime } = await import("./apple-container.js");
    return new AppleContainerRuntime();
  }
  // "auto": prefer apple-container on darwin when the CLI exists,
  // else fall through to docker.
  if (process.platform === "darwin" && (await hasCli("container"))) {
    if (testOverrides?.apple) return testOverrides.apple();
    const { AppleContainerRuntime } = await import("./apple-container.js");
    return new AppleContainerRuntime();
  }
  if (await hasCli("docker")) {
    if (testOverrides?.docker) return testOverrides.docker();
    const { DockerRuntime } = await import("./docker.js");
    return new DockerRuntime();
  }
  void mkDocker;
  void mkApple;
  throw new Error(
    "container.runtime=auto: neither `container` nor `docker` is on PATH",
  );
}

/**
 * `$ <name> --version` with a short timeout. Failures (ENOENT / non-
 * zero) all resolve to `false`.
 */
async function checkCli(name: string): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(name, ["--version"], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
      // Don't hang forever on a wedged CLI.
      const t = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve(false);
      }, 3000);
      if (typeof t.unref === "function") t.unref();
    } catch {
      resolve(false);
    }
  });
}

// ── Adaptor + workspace extras ─────────────────────────────────────

interface ContainerWorkspaceExtra {
  workspaceID: string;
  seedStrategy: "worktree" | "bind-cwd";
  worktreeDirectory: string | null;
  worktreeBranch: string | null;
  sourceBranch: string | null;
  gitOrigin: string | null;
  image: string;
  containerId: string | null;
  publishedPort: number | null;
  publishedHost: string | null;
}

/**
 * OpenCode sometimes hands us a frozen / proxy `WorkspaceInfo.extra`.
 * Assigning `publishedPort` / `publishedHost` in strict mode then throws
 * `TypeError` and can take down the whole extension host. We keep the
 * authoritative publish endpoint here and only *try* to mirror onto
 * `extra` when the object is extensible.
 */
interface ContainerPublishCacheEntry {
  containerId: string;
  publishedHost: string;
  publishedPort: number;
}

function tryMirrorPublishToExtra(
  extra: ContainerWorkspaceExtra | null,
  entry: ContainerPublishCacheEntry,
): void {
  if (!extra) return;
  try {
    extra.containerId = entry.containerId;
    extra.publishedHost = entry.publishedHost;
    extra.publishedPort = entry.publishedPort;
  } catch {
    /* frozen / readonly extra — cache is still authoritative */
  }
}

export interface ContainerAdaptor extends WorkspaceAdaptor {
  dispose(): Promise<void>;
}

export interface CreateContainerAdaptorOptions {
  config: DaytonaPluginConfig;
  cwd: string;
  /** Test override — skip the default `pickRuntime()` call. */
  runtime?: ContainerRuntime;
  /** Test override — skip spawning the real rust-proxy daemon. */
  daemon?: LocalProxyDaemon;
  /**
   * Health-poll config for the inside-container `opencode serve`
   * readiness check. Default 60 attempts @ 1s. `maxAttempts: 0`
   * disables polling (tests).
   */
  healthPoll?: { maxAttempts?: number; intervalMs?: number };
  /** Test override — inject a runtime picker without hitting the CLI. */
  runtimePicker?: (cfg: ContainerSection) => Promise<ContainerRuntime>;
  /**
   * Test override — skip spawning the local daemon (tests don't run
   * a real rust-proxy). When true, `create()` composes env vars with
   * stubbed proxy URLs and never calls `daemon.acquire()`.
   */
  skipLocalProxy?: boolean;
}

const DEFAULT_HEALTH_ATTEMPTS = 60;
const DEFAULT_HEALTH_INTERVAL_MS = 1000;

/**
 * Build a container-backed workspace adaptor. The returned object is
 * handed to `input.experimental_workspace.register("container", …)`.
 */
export async function createContainerAdaptor(
  opts: CreateContainerAdaptorOptions,
): Promise<ContainerAdaptor> {
  const baseCfg = opts.config.daytona;
  const containerCfg = opts.config.container;
  if (!containerCfg) {
    throw new Error(
      "createContainerAdaptor called without `container` section in config",
    );
  }

  const cfg: DaytonaPluginConfig["daytona"] = {
    ...baseCfg,
    secrets: [
      ...baseCfg.secrets,
      ...synthesizeGithubSecrets(baseCfg.git?.githubToken, baseCfg.secrets),
    ],
  };

  const runtime =
    opts.runtime ??
    (opts.runtimePicker
      ? await opts.runtimePicker(containerCfg)
      : await pickRuntime(containerCfg));

  // Daemon is lazily acquired on the first create() call. Each
  // successful acquire() returns a handle owned by that workspace;
  // release() decrements the refcount. `dispose()` calls
  // daemon.shutdown() which kicks the child process once all
  // refcounts drain.
  const hostGateway = await runtime.hostGatewayForContainer();
  const daemon =
    opts.daemon ??
    new LocalProxyDaemon({
      config: cfg,
      hostGateway,
      skipSpawn: opts.skipLocalProxy,
    });

  // Per-workspace proxy handles so remove() can release() the right
  // one. Keyed by WorkspaceInfo.id.
  const proxyHandles = new Map<string, LocalProxyHandle>();
  /** Published opencode-serve endpoint after a successful `create()`. */
  const publishCache = new Map<string, ContainerPublishCacheEntry>();

  const healthPoll = {
    maxAttempts: opts.healthPoll?.maxAttempts ?? DEFAULT_HEALTH_ATTEMPTS,
    intervalMs: opts.healthPoll?.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS,
  };

  const adaptor: WorkspaceAdaptor = {
    name: runtime.kind === "apple-container" ? "Apple Container" : "Docker",
    description:
      runtime.kind === "apple-container"
        ? "Create a workspace in a local Apple Container"
        : "Create a workspace in a local Docker container",
    configure: (info) => configureImpl(info, opts.cwd, containerCfg),
    create: async (info) => {
      await createImpl({
        info,
        cwd: opts.cwd,
        config: cfg,
        containerCfg,
        runtime,
        daemon,
        proxyHandles,
        publishCache,
        healthPoll,
        skipLocalProxy: opts.skipLocalProxy ?? false,
      });
    },
    remove: async (info) => {
      await removeImpl({
        info,
        cwd: opts.cwd,
        config: cfg,
        runtime,
        proxyHandles,
        publishCache,
      });
    },
    target: async (info) => {
      return targetImpl({
        info,
        runtime,
        containerCfg,
        publishCache,
      });
    },
  };

  return Object.assign(adaptor, {
    dispose: async () => {
      // Release any outstanding handles (shouldn't be any — remove()
      // is the normal path — but defensive for opencode crashes).
      for (const h of proxyHandles.values()) {
        await h.release().catch(() => undefined);
      }
      proxyHandles.clear();
      publishCache.clear();
      await daemon.shutdown();
    },
  });
}

// ── Hook implementations ────────────────────────────────────────────

async function configureImpl(
  info: WorkspaceInfo,
  cwd: string,
  containerCfg: ContainerSection,
): Promise<WorkspaceInfo> {
  const isGit = isGitRepo(cwd);
  const branch = isGit ? getCurrentBranch(cwd) : null;
  const origin = isGit ? getOrigin(cwd) : null;

  if (!isGit) {
    const extra: ContainerWorkspaceExtra = {
      workspaceID: info.id,
      seedStrategy: "bind-cwd",
      worktreeDirectory: null,
      worktreeBranch: null,
      sourceBranch: null,
      gitOrigin: null,
      image: containerCfg.image,
      containerId: null,
      publishedPort: null,
      publishedHost: null,
    };
    return {
      ...info,
      name: info.name || defaultWorkspaceName(info.id, branch),
      branch: null,
      directory: cwd,
      extra,
    };
  }

  const wt = makeWorktreeInfo({
    cwd,
    projectID: info.projectID,
    name: info.name || undefined,
  });

  const extra: ContainerWorkspaceExtra = {
    workspaceID: info.id,
    seedStrategy: "worktree",
    worktreeDirectory: wt.directory,
    worktreeBranch: wt.branch,
    sourceBranch: branch,
    gitOrigin: origin,
    image: containerCfg.image,
    containerId: null,
    publishedPort: null,
    publishedHost: null,
  };
  return {
    ...info,
    name: info.name || wt.name,
    branch: wt.branch,
    directory: wt.directory,
    extra,
  };
}

async function createImpl(args: {
  info: WorkspaceInfo;
  cwd: string;
  config: DaytonaPluginConfig["daytona"];
  containerCfg: ContainerSection;
  runtime: ContainerRuntime;
  daemon: LocalProxyDaemon;
  proxyHandles: Map<string, LocalProxyHandle>;
  publishCache: Map<string, ContainerPublishCacheEntry>;
  healthPoll: { maxAttempts: number; intervalMs: number };
  skipLocalProxy: boolean;
}): Promise<void> {
  const extra = args.info.extra as ContainerWorkspaceExtra | null;
  if (!extra || !extra.workspaceID) {
    throw new Error("container adaptor.create called before configure()");
  }

  // 1. Materialize worktree (git cwds) — identical to the Daytona
  //    flow. For non-git cwds we bind-mount the cwd directly.
  let sourceRoot: string;
  if (extra.seedStrategy === "worktree" && extra.worktreeDirectory && extra.worktreeBranch) {
    const wt: WorktreeInfo = {
      name: extra.workspaceID,
      branch: extra.worktreeBranch,
      directory: extra.worktreeDirectory,
    };
    createWorktree(args.cwd, wt);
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

  // 2. Ensure the host-side rust-proxy is up and grab a handle.
  const handle = await args.daemon.acquire();
  args.proxyHandles.set(args.info.id, handle);

  // Inside the container the CA PEM lives at a well-known path that
  // the image's entrypoint copies into the system trust store. We
  // mount the host-side PEM into that exact path read-only.
  const caPathInContainer = "/mnt/opencode/ca.pem";

  // 3. Compose env vars. `extraEnv` last so the user can override
  //    anything the adaptor sets by default.
  const env: Record<string, string> = {
    ...buildWorkspaceEnv({
      workspaceId: extra.workspaceID,
      config: args.config,
      httpProxyUrl: handle.mitmProxyUrl,
      llmProxyBaseUrl: handle.llmProxyBaseUrl,
      adminToken: handle.adminToken,
      caCertPath: caPathInContainer,
    }),
    // The entrypoint reads this to know where to install the CA
    // PEM before launching opencode serve.
    OPENCODE_CA_CERT_PATH: caPathInContainer,
    OPENCODE_WORKSPACE_ROOT: args.containerCfg.workspaceRoot,
    OPENCODE_PROJECT_ID: args.info.projectID,
    ...args.containerCfg.extraEnv,
  };

  // 4. Mounts: the worktree → workspaceRoot, the CA PEM, plus
  //    anything the user added via `extraMounts`. Worktree goes
  //    read-write so the agent can modify it from inside.
  const mounts: ContainerMountSpec[] = [
    {
      hostPath: sourceRoot,
      containerPath: args.containerCfg.workspaceRoot,
      readOnly: false,
    },
    {
      hostPath: handle.caCertPath,
      containerPath: caPathInContainer,
      readOnly: true,
    },
    ...args.containerCfg.extraMounts,
  ];

  const containerName = sanitizeName(
    `opencode-${args.info.name || extra.workspaceID}-${extra.workspaceID.slice(0, 8)}`,
  );

  const instance = await args.runtime.create({
    image: extra.image,
    name: containerName,
    envVars: env,
    mounts,
    publishPorts: [
      {
        hostIp: args.containerCfg.publishHost,
        hostPort: 0, // let the runtime pick a free port
        containerPort: OC_PORT,
      },
    ],
    labels: {
      "managed-by": "opencode-daytona",
      role: "workspace",
      "workspace.id": extra.workspaceID,
      "workspace.name": args.info.name || extra.workspaceID,
    },
    // Each runtime wires its own `host.docker.internal` entry
    // appropriately in create() — Docker uses the magic
    // `host-gateway` token, Apple Container uses the resolved bridge
    // IP. Don't duplicate it here or docker will complain about the
    // hostname-as-IP collision ("invalid IP address in add-host").
    workdir: args.containerCfg.workspaceRoot,
  });

  const published = instance.publishedPorts[OC_PORT];
  if (!published) {
    throw new Error(
      `container ${instance.id} did not publish opencode port ${OC_PORT}`,
    );
  }
  const publishedHost = clientHostForBindAddress(
    (published.hostIp && published.hostIp.trim()) || args.containerCfg.publishHost,
  );
  const publishedPort = published.hostPort;

  // 5. Health poll — the image's entrypoint runs opencode serve on
  //    OC_PORT; we loop the host-published URL until /config answers.
  if (args.healthPoll.maxAttempts > 0) {
    const url = `http://${publishedHost}:${publishedPort}/config`;
    await pollHealth(url, {
      maxAttempts: args.healthPoll.maxAttempts,
      intervalMs: args.healthPoll.intervalMs,
      label: "opencode serve (container)",
    });
  }

  const entry: ContainerPublishCacheEntry = {
    containerId: instance.id,
    publishedHost,
    publishedPort,
  };
  args.publishCache.set(args.info.id, entry);
  tryMirrorPublishToExtra(extra, entry);
}

async function removeImpl(args: {
  info: WorkspaceInfo;
  cwd: string;
  config: DaytonaPluginConfig["daytona"];
  runtime: ContainerRuntime;
  proxyHandles: Map<string, LocalProxyHandle>;
  publishCache: Map<string, ContainerPublishCacheEntry>;
}): Promise<void> {
  const extra = args.info.extra as ContainerWorkspaceExtra | null;

  const cached = args.publishCache.get(args.info.id);
  const containerId =
    cached?.containerId ??
    extra?.containerId ??
    (await resolveContainerId(args.info, args.runtime));
  if (containerId) {
    try {
      const inst = await args.runtime.get(containerId);
      await inst.delete();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[opencode-daytona] container delete failed for ${containerId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const handle = args.proxyHandles.get(args.info.id);
  if (handle) {
    args.proxyHandles.delete(args.info.id);
    await handle.release().catch(() => undefined);
  }
  args.publishCache.delete(args.info.id);

  // Mirror the Daytona adaptor's behavior: leave the worktree in
  // place by default so the user has a git-native surface to merge
  // from. `daytona.worktree.removeOnWorkspaceRemove=true` opts into
  // the cleanup.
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
      /* best-effort */
    }
  }
}

async function targetImpl(args: {
  info: WorkspaceInfo;
  runtime: ContainerRuntime;
  containerCfg: ContainerSection;
  publishCache: Map<string, ContainerPublishCacheEntry>;
}): Promise<
  | { type: "remote"; url: string; headers?: Record<string, string> }
  | { type: "local"; directory: string }
> {
  const cached = args.publishCache.get(args.info.id);
  if (cached && cached.publishedPort > 0) {
    return {
      type: "remote",
      url: `http://${cached.publishedHost}:${cached.publishedPort}`,
    };
  }

  const extra = args.info.extra as ContainerWorkspaceExtra | null;

  // Fast path: same-process call, `extra` still populated from create().
  if (extra?.publishedPort != null && extra.publishedPort > 0) {
    const host = clientHostForBindAddress(
      (extra.publishedHost && extra.publishedHost.trim()) ||
        args.containerCfg.publishHost,
    );
    return {
      type: "remote",
      url: `http://${host}:${extra.publishedPort}`,
    };
  }

  // Slow path: opencode persists what `configure()` returned but does
  // NOT re-persist the fields we mutate during `create()`, so for any
  // target() call outside the original create() call-chain (including
  // the immediate post-create session bootstrap opencode fires) the
  // `containerId` + port fields are stale. Rediscover by label.
  const inst = await findContainerByWorkspaceId(args.info.id, args.runtime);
  if (!inst) {
    throw new Error(
      `container adaptor.target: no container found for workspace ${args.info.id}`,
    );
  }
  const published = findPublishedEntrypoint(inst);
  if (!published) {
    throw new Error(
      `container adaptor.target: container ${inst.id} has no published opencode port yet`,
    );
  }
  // Cache on the live WorkspaceInfo so subsequent calls within this
  // process hit the fast path.
  const host = clientHostForBindAddress(
    (published.hostIp && published.hostIp.trim()) || args.containerCfg.publishHost,
  );
  const entry: ContainerPublishCacheEntry = {
    containerId: inst.id,
    publishedHost: host,
    publishedPort: published.hostPort,
  };
  args.publishCache.set(args.info.id, entry);
  tryMirrorPublishToExtra(extra, entry);
  return {
    type: "remote",
    url: `http://${host}:${published.hostPort}`,
  };
}

/**
 * Discover the workspace's container instance by label. Used by both
 * `target()` and `remove()` when `WorkspaceInfo.extra.containerId` is
 * stale — opencode doesn't re-persist `create()`'s mutations.
 */
async function resolveContainerId(
  info: WorkspaceInfo,
  runtime: ContainerRuntime,
): Promise<string | null> {
  const inst = await findContainerByWorkspaceId(info.id, runtime);
  return inst?.id ?? null;
}

async function findContainerByWorkspaceId(
  workspaceId: string,
  runtime: ContainerRuntime,
): Promise<ContainerInstance | null> {
  try {
    const all = await runtime.list();
    return (
      all.find(
        (c) =>
          c.labels?.["managed-by"] === "opencode-daytona" &&
          c.labels?.role === "workspace" &&
          c.labels?.["workspace.id"] === workspaceId,
      ) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Prefer the container port we care about (OC_PORT); fall back to the
 * first published port if we can't find OC_PORT explicitly (e.g. the
 * image was rebuilt with a different port but the existing container
 * still runs the old one).
 */
function findPublishedEntrypoint(
  inst: ContainerInstance,
): { hostIp: string; hostPort: number } | null {
  const preferred = inst.publishedPorts[OC_PORT];
  if (preferred) return preferred;
  const first = Object.values(inst.publishedPorts)[0];
  return first ?? null;
}

/**
 * Docker and Apple Container both constrain container names to
 * `[A-Za-z0-9_.-]`; workspace names can contain slashes and other
 * friendly characters. Replace anything non-matching with `-` and
 * cap the length.
 */
function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 63) : "opencode-workspace";
}
