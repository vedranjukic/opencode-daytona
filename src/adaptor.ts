/**
 * OpenCode `experimental_workspace` adaptor: "daytona" type.
 *
 * Wires together the provider, proxy, sync, target forwarder, and runtime
 * initialization pieces into the four hooks (configure, create, remove,
 * target) that OpenCode calls.
 */

import type { WorkspaceAdaptor, WorkspaceInfo } from "@opencode-ai/plugin";
import { randomUUID } from "node:crypto";
import type { DaytonaPluginConfig, Secret } from "./config.js";
import type { SandboxInstance, SandboxProvider } from "./providers/types.js";
import { ProxyManager, type ProxyEndpoints } from "./proxy/manager.js";
import {
  SignedUrlCache,
  TargetManager,
} from "./target/index.js";
import { getOrigin, getCurrentBranch } from "./sync/git-sync.js";
import { seedCode, type Transport } from "./sync/index.js";
import { initWorkspace, OC_PORT, WORKSPACE_ROOT } from "./runtime/workspace-init.js";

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
}

interface WorkspaceExtra {
  workspaceID: string;
  gitOrigin: string | null;
  seedStrategy: "git" | "rsync";
  snapshot: string;
  /** Populated in create(); null before then. */
  sandboxId: string | null;
  /** Populated in create(); null before. */
  proxyEndpoints?: ProxyEndpoints;
}

// ── Public builder ──────────────────────────────────────────────────

export function createDaytonaAdaptor(
  opts: CreateDaytonaAdaptorOptions,
): WorkspaceAdaptor & { dispose: () => Promise<void> } {
  const cfg = opts.config.daytona;
  const provider = opts.provider;
  const targetMgr = opts.targetManager ?? new TargetManager();
  const proxyMgr =
    opts.proxyManager ?? new ProxyManager({ provider, config: cfg });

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
        seedTransport: opts.seedTransport ?? "auto",
        healthPoll: {
          maxAttempts:
            opts.healthPoll?.maxAttempts ?? DEFAULT_HEALTH_ATTEMPTS,
          intervalMs:
            opts.healthPoll?.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS,
        },
      });
    },
    remove: async (info) => {
      await removeImpl({ info, provider, targetMgr });
    },
    target: async (info) => targetImpl({ info, provider, targetMgr }),
  };

  return Object.assign(adaptor, {
    dispose: async () => {
      await targetMgr.shutdown();
      await proxyMgr.shutdown();
    },
  });
}

// ── Hook implementations ────────────────────────────────────────────

async function configureImpl(
  info: WorkspaceInfo,
  cwd: string,
  cfg: DaytonaPluginConfig["daytona"],
): Promise<WorkspaceInfo> {
  const { isGitRepo } = await import("./sync/git-sync.js");
  const isGit = isGitRepo(cwd);
  const gitOrigin = isGit ? getOrigin(cwd) : null;
  const branch = isGit ? getCurrentBranch(cwd) : null;
  const extra: WorkspaceExtra = {
    workspaceID: info.id,
    gitOrigin,
    // Treat any git repo as "git" strategy; `seedCode` will still fall
    // back to rsync-the-whole-tree when no origin is available to clone.
    seedStrategy: isGit ? "git" : "rsync",
    snapshot: cfg.workspace.snapshot,
    sandboxId: null,
  };
  return {
    ...info,
    name: info.name || defaultWorkspaceName(info.id, branch),
    branch,
    directory: null,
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
  seedTransport: Transport;
  healthPoll: { maxAttempts: number; intervalMs: number };
}): Promise<void> {
  const extra = args.info.extra as WorkspaceExtra;
  if (!extra || !extra.workspaceID) {
    throw new Error("adaptor.create called before configure()");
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
  });
  extra.sandboxId = sandbox.id;
  extra.proxyEndpoints = proxy;

  // 3. Seed code.
  await seedCode({
    cwd: args.cwd,
    sandbox,
    strategy: extra.seedStrategy,
    gitOrigin: extra.gitOrigin,
    ignore: args.config.sync,
    remoteRoot: WORKSPACE_ROOT,
    branch: args.info.branch,
    transport: args.seedTransport,
  });

  // 4. Stand the loopback forwarder up so we have a stable URL to poll.
  //    `target()` later will short-circuit to the same entry.
  const loopbackUrl = await args.targetMgr.forWorkspace(args.info.id, () =>
    makeWorkspaceCache(args.provider, sandbox.id),
  );

  // 5. Init supervisor + CA cert, poll health through the loopback.
  await initWorkspace({
    sandbox,
    workspaceID: extra.workspaceID,
    caCertPem: proxy.caCertPem,
    healthUrl: args.healthPoll.maxAttempts > 0 ? loopbackUrl : undefined,
    maxHealthAttempts: args.healthPoll.maxAttempts,
    healthIntervalMs: args.healthPoll.intervalMs,
  });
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

async function removeImpl(args: {
  info: WorkspaceInfo;
  provider: SandboxProvider;
  targetMgr: TargetManager;
}): Promise<void> {
  const extra = args.info.extra as WorkspaceExtra | null;
  await args.targetMgr.stop(args.info.id);
  if (extra?.sandboxId) {
    try {
      const sbx = await args.provider.get(extra.sandboxId);
      await sbx.delete();
    } catch {
      /* sandbox may already be gone */
    }
  }
}

async function targetImpl(args: {
  info: WorkspaceInfo;
  provider: SandboxProvider;
  targetMgr: TargetManager;
}): Promise<
  | { type: "remote"; url: string; headers?: Record<string, string> }
  | { type: "local"; directory: string }
> {
  const extra = args.info.extra as WorkspaceExtra | null;
  if (!extra?.sandboxId) {
    throw new Error(`adaptor.target called before create() for ${args.info.id}`);
  }
  const sandboxId = extra.sandboxId;
  const url = await args.targetMgr.forWorkspace(args.info.id, () =>
    makeWorkspaceCache(args.provider, sandboxId),
  );
  return { type: "remote", url };
}

// ── Env construction (tested in unit tests) ─────────────────────────

export interface BuildEnvParams {
  workspaceId: string;
  config: DaytonaPluginConfig["daytona"];
  proxy: {
    llmProxyUrl: string;
    secretsProxyUrl: string;
    caCertPath: string;
  };
}

export function buildSandboxEnv(p: BuildEnvParams): Record<string, string> {
  const llmBase = p.proxy.llmProxyUrl.replace(/\/$/, "");
  const env: Record<string, string> = {
    OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
    OPENCODE_WORKSPACE_ID: p.workspaceId,
    HTTPS_PROXY: p.proxy.secretsProxyUrl,
    NODE_EXTRA_CA_CERTS: p.proxy.caCertPath,
  };

  // Per-provider env overrides. Keys are deliberately placeholders; the
  // real key never leaves the control-plane host.
  if (p.config.providers.anthropic) {
    env.ANTHROPIC_BASE_URL = `${llmBase}/anthropic`;
    env.ANTHROPIC_API_KEY = placeholderKey("anthropic");
  }
  if (p.config.providers.openai) {
    env.OPENAI_BASE_URL = `${llmBase}/openai`;
    env.OPENAI_API_KEY = placeholderKey("openai");
  }

  // Placeholders for configured secrets so SDKs can initialize.
  for (const secret of p.config.secrets) {
    if (!(secret.name in env)) env[secret.name] = placeholderSecret(secret);
  }

  return env;
}

function placeholderKey(provider: string): string {
  return `sk-opencode-daytona-placeholder-${provider}`;
}

function placeholderSecret(secret: Secret): string {
  return `opencode-daytona-placeholder-${secret.name}`;
}

function defaultWorkspaceName(id: string, branch: string | null): string {
  const tail = id.split("-").slice(-1)[0]?.slice(0, 6) ?? "wk";
  return branch ? `${branch}-${tail}` : `workspace-${tail}`;
}
