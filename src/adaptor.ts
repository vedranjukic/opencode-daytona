/**
 * OpenCode `experimental_workspace` adaptor: "daytona" type.
 *
 * Wires together the provider, proxy, sync, target forwarder, and runtime
 * initialization pieces into the four hooks (configure, create, remove,
 * target) that OpenCode calls.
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
import { getOrigin, getCurrentBranch } from "./sync/git-sync.js";
import { synthesizeGithubSecrets } from "./github-auth.js";
import { seedCode, type Transport } from "./sync/index.js";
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
        skipLocalProxy: opts.skipLocalProxy ?? false,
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
  skipLocalProxy: boolean;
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

  // 6. Seed code. If strategy="git" the sandbox itself runs `git clone`,
  //    which goes through the local proxy we just started — any secret
  //    domain (e.g. a private registry) will get the right credential.
  await seedCode({
    cwd: args.cwd,
    sandbox,
    strategy: extra.seedStrategy,
    gitOrigin: extra.gitOrigin,
    ignore: args.config.sync,
    remoteRoot: root,
    branch: args.info.branch,
    transport: args.seedTransport,
  });

  // 7. Stand the loopback forwarder up so we have a stable URL to poll.
  //    `target()` later will short-circuit to the same entry.
  const loopbackUrl = await args.targetMgr.forWorkspace(args.info.id, () =>
    makeWorkspaceCache(args.provider, sandbox.id),
  );

  // 8. Init supervisor, poll health through the loopback.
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
  await args.targetMgr.stop(args.info.id);
  const sandboxId = await resolveSandboxId(args.info, args.provider);
  if (sandboxId) {
    try {
      const sbx = await args.provider.get(sandboxId);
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
