/**
 * Lazy, shared proxy-sandbox lifecycle manager.
 *
 * Provisions exactly one Daytona sandbox (named `daytona.proxy.sandboxName`)
 * running the Rust `opencode-daytona-proxy` binary in proxy-server mode.
 * The binary exposes three things:
 *
 *   - Public HTTP :3000  — LLM reverse-proxy (`/llm-proxy/{anthropic,openai}/*`)
 *                          and WebSocket tunnel bridge (`/tunnel`).
 *   - Internal :9340     — MITM proxy the tunnel bridges into.
 *   - Loopback :9341     — admin HTTP (PUT/GET /admin/config, /health).
 *
 * Real LLM keys and user secrets are NOT passed at sandbox creation time —
 * they are pushed post-start to `/admin/config` via an in-sandbox `curl`,
 * so Daytona's audit log of sandbox creation never sees them.
 *
 * Keys/secrets are swapped atomically via `arc-swap` inside the Rust
 * binary, so calling `ensureRunning()` or `pushConfig()` again for a
 * rolled-over key is a zero-downtime update.
 */

import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import type {
  SandboxInstance,
  SandboxProvider,
} from "../providers/types.js";
import type { DaytonaPluginConfig } from "../config.js";
import { loadOrCreateCa, type CaPair } from "./ca.js";
import { resolveProxyBinary } from "../runtime/proxy-binary.js";
import { shellEscape } from "../runtime/shell.js";

const SUPERVISOR_SESSION = "proxy-server";

function generateAdminToken(): string {
  return `oc-proxy-${randomBytes(24).toString("hex")}`;
}

export interface ProxyEndpoints {
  /** Public HTTPS URL of the LLM reverse-proxy (signed preview URL). */
  llmProxyUrl: string;
  /** Public WebSocket URL of the tunnel bridge (`llmProxyUrl + /tunnel`, wss://). */
  tunnelWsUrl: string;
  /** CA cert PEM the workspace must trust for MITM'd secret domains. */
  caCertPem: string;
  /** Absolute path inside the workspace to write the CA PEM to. */
  caCertPath: string;
  /**
   * Bearer token gating `/admin/*` and `/llm-proxy/*`. Also needed by the
   * workspace as its placeholder Anthropic/OpenAI API key so the shared
   * LLM proxy authenticates requests coming through.
   */
  adminToken: string;
}

export interface ProxyManagerOptions {
  provider: SandboxProvider;
  config: DaytonaPluginConfig["daytona"];
  /** Override cache dir for CA generation (tests). */
  cacheDir?: string;
  /**
   * Whether to actually push config to `/admin/config` via in-sandbox curl
   * after provisioning. Disabled by default in tests so the FakeSandbox
   * doesn't try to fire a real curl — unit tests assert on the request
   * shape directly via `pushConfig` public method.
   */
  bootstrap?: boolean;
}

const LLM_PORT = 3000;
const MITM_PORT = 9340;
const ADMIN_PORT = 9341;
const SIGNED_URL_TTL_SECS = 86_400; // 24 h (Daytona max)

export class ProxyManager {
  private readonly opts: ProxyManagerOptions;
  private inflight: Promise<ProxyEndpoints> | null = null;
  private current: { sandbox: SandboxInstance; endpoints: ProxyEndpoints } | null = null;
  /**
   * Bearer token for `/admin/*` + `/llm-proxy/*` auth. Not generated up
   * front: `doEnsure()` recovers the existing sandbox's `PROXY_AUTH_TOKEN`
   * env var on re-attach, and only generates a fresh token when
   * provisioning a brand-new sandbox. Persisting it this way means host-
   * process restarts don't invalidate the running binary's token.
   */
  private adminToken: string | null = null;

  constructor(opts: ProxyManagerOptions) {
    this.opts = { bootstrap: true, ...opts };
  }

  /**
   * Bearer token for LLM-proxy + admin auth. Only available after
   * `ensureRunning()` has resolved. Throws before then to prevent
   * callers from sampling an undefined value.
   */
  get token(): string {
    if (!this.adminToken) {
      throw new Error("ProxyManager.token accessed before ensureRunning()");
    }
    return this.adminToken;
  }

  async ensureRunning(): Promise<ProxyEndpoints> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doEnsure().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async shutdown(): Promise<void> {
    // Never tear down the shared proxy sandbox — it's shared across
    // workspaces; best-effort stopping is up to the user.
    this.current = null;
  }

  /**
   * Push the current LLM keys + user secrets to the sandbox by invoking
   * the proxy binary's own `push-config` subcommand, which does the
   * bearer-authed `PUT /admin/config` against its own loopback admin
   * port. Using the binary itself avoids depending on `curl` / `wget` /
   * any other HTTP client being in the snapshot.
   *
   * Safe to call repeatedly; `arc-swap` inside the Rust binary makes
   * the replacement atomic. The body is routed through a temp file so
   * shell quoting / argv length limits never bite.
   */
  async pushConfig(
    sandbox: SandboxInstance = this.requireCurrent(),
  ): Promise<void> {
    const body = JSON.stringify({
      keys: {
        anthropic: this.opts.config.providers.anthropic?.apiKey,
        openai: this.opts.config.providers.openai?.apiKey,
      },
      secrets: this.opts.config.secrets,
    });
    const tmpPath = "/tmp/opencode-daytona-admin.json";
    await sandbox.fs.uploadFile(Buffer.from(body, "utf8"), tmpPath);
    const binaryPath = await resolveProxyBinary(sandbox);
    // Pass the token via env, not argv, so `ps` / `/proc/<pid>/cmdline`
    // don't leak it to anything watching processes on the sandbox.
    const res = await sandbox.process.executeCommand(
      [
        `PROXY_AUTH_TOKEN=${shellEscape(this.token)}`,
        `ADMIN_PORT=${ADMIN_PORT}`,
        shellEscape(binaryPath),
        `push-config`,
        shellEscape(tmpPath),
        `; rc=$?`,
        `; shred -u ${tmpPath} 2>/dev/null || rm -f ${tmpPath}`,
        `; exit $rc`,
      ].join(" "),
    );
    if ((res.exitCode ?? 0) !== 0) {
      throw new Error(
        `proxy admin push failed (exit ${res.exitCode}): ${res.result ?? ""}`,
      );
    }
  }

  private requireCurrent(): SandboxInstance {
    if (!this.current) {
      throw new Error("ProxyManager.pushConfig called before ensureRunning");
    }
    return this.current.sandbox;
  }

  private async doEnsure(): Promise<ProxyEndpoints> {
    const ca = loadOrCreateCa(this.opts.cacheDir);
    const existing = await this.findExisting();

    let sandbox: SandboxInstance;
    if (!existing) {
      // First-time provisioning: mint a fresh token and bake it into the
      // sandbox's env so subsequent host restarts can recover it.
      this.adminToken = generateAdminToken();
      sandbox = await this.provision(ca);
    } else {
      sandbox = existing;
      if (existing.state === "stopped") {
        await existing.start();
      }
      // Recover the token from the running sandbox's env. It was baked
      // in at `provision()` time on first run; reading it here avoids
      // the 401 loop when the host process is restarted and a fresh
      // random token would no longer match the running binary's.
      this.adminToken =
        (await this.recoverAdminToken(sandbox)) ?? generateAdminToken();
    }

    const endpoints = await this.resolveEndpoints(sandbox, ca);

    if (this.opts.bootstrap) {
      // Make sure the Rust binary is running as a supervised Daytona
      // session. We explicitly don't rely on the snapshot's ENTRYPOINT:
      // (a) lets users point `proxy.snapshot` at any Linux image,
      // (b) still works for sandboxes left over from older iterations
      //     of the plugin that had a different ENTRYPOINT.
      await this.ensureServerSession(sandbox, ca);
      // Retry until admin endpoint answers — binary may take ~1s to bind.
      await this.pushConfigWithRetry(sandbox);
    }

    this.current = { sandbox, endpoints };
    return endpoints;
  }

  /**
   * Start (or leave running) the Rust proxy binary as a persistent
   * Daytona session. Idempotent: createSession is a no-op if the session
   * already exists, and the bash-loop means calling it twice won't
   * double-start the binary (second invocation fails to bind → retries).
   */
  private async ensureServerSession(
    sandbox: SandboxInstance,
    ca: CaPair,
  ): Promise<void> {
    const binary = await resolveProxyBinary(sandbox);
    try {
      await sandbox.process.createSession(SUPERVISOR_SESSION);
    } catch (err) {
      // Daytona returns `conflict: session already exists` when the
      // session was created on a previous `ensureRunning()` call against
      // a persisted proxy sandbox. That's fine — we still append a new
      // supervisor command below. Re-throw anything else.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/already exists/i.test(msg)) throw err;
    }
    const env = this.serverEnv(ca);
    const envLines = Object.entries(env)
      .map(([k, v]) => `export ${k}=${shellEscape(v)}`)
      .join("\n");
    const script = `
set -e
mkdir -p "$HOME/.opencode-daytona"
LOG="$HOME/.opencode-daytona/proxy-server.log"
${envLines}
while true; do
  ${shellEscape(binary)} >> "$LOG" 2>&1
  echo "[proxy-server] exited at $(date -u +%FT%TZ), restarting in 1s" >> "$LOG"
  sleep 1
done
`;
    await sandbox.process.executeSessionCommand(SUPERVISOR_SESSION, {
      command: `bash -lc ${shellEscape(script)}`,
      async: true,
    });
  }

  private serverEnv(ca: CaPair): Record<string, string> {
    return {
      CA_CERT_PEM: ca.certPem,
      CA_KEY_PEM: ca.keyPem,
      PROXY_AUTH_TOKEN: this.token,
      MITM_PROXY_PORT: String(MITM_PORT),
      MITM_LISTEN_HOST: "127.0.0.1",
      PROXY_PORT: String(LLM_PORT),
      ADMIN_PORT: String(ADMIN_PORT),
      RUST_LOG: "opencode_daytona_proxy=info",
    };
  }

  private async pushConfigWithRetry(sandbox: SandboxInstance): Promise<void> {
    const maxAttempts = 20;
    const intervalMs = 500;
    let lastErr: unknown = null;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        await this.pushConfig(sandbox);
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /**
   * Read `PROXY_AUTH_TOKEN` from the running sandbox's environment so a
   * fresh host-process can re-attach to a pre-existing shared proxy
   * without invalidating its admin auth. Returns `null` on any failure
   * (empty output, non-zero exit, stripped env, etc.) — callers fall
   * back to minting a new token, which only works against fresh sandboxes.
   */
  private async recoverAdminToken(
    sandbox: SandboxInstance,
  ): Promise<string | null> {
    try {
      const res = await sandbox.process.executeCommand(
        `printenv PROXY_AUTH_TOKEN`,
      );
      if ((res.exitCode ?? 0) !== 0) return null;
      const token = (res.result ?? "").trim();
      return token.length > 0 ? token : null;
    } catch {
      return null;
    }
  }

  private async findExisting(): Promise<SandboxInstance | null> {
    const list = await this.opts.provider.list();
    for (const sbx of list) {
      if (sbx.name === this.opts.config.proxy.sandboxName) return sbx;
      if (
        sbx.labels?.role === "proxy" &&
        sbx.labels["proxy.name"] === this.opts.config.proxy.sandboxName
      )
        return sbx;
    }
    return null;
  }

  private async provision(ca: CaPair): Promise<SandboxInstance> {
    // Deliberately NO real keys or secrets at creation — those are pushed
    // post-start to /admin/config. This keeps Daytona's stored creation
    // payload free of sensitive material.
    const envVars: Record<string, string> = {
      CA_CERT_PEM: ca.certPem,
      CA_KEY_PEM: ca.keyPem,
      PROXY_AUTH_TOKEN: this.token,
      MITM_PROXY_PORT: String(MITM_PORT),
      PROXY_PORT: String(LLM_PORT),
      ADMIN_PORT: String(ADMIN_PORT),
      RUST_LOG: "opencode_daytona_proxy=info",
    };

    const sandbox = await this.opts.provider.create({
      snapshot: this.opts.config.proxy.snapshot,
      name: this.opts.config.proxy.sandboxName,
      autoStopInterval: this.opts.config.proxy.autoStopMinutes,
      envVars,
      labels: {
        role: "proxy",
        "proxy.name": this.opts.config.proxy.sandboxName,
        "managed-by": "opencode-daytona",
      },
    });

    return sandbox;
  }

  private async resolveEndpoints(sandbox: SandboxInstance, ca: CaPair): Promise<ProxyEndpoints> {
    const llm = await sandbox.getSignedPreviewUrl(LLM_PORT, SIGNED_URL_TTL_SECS);
    const llmHttpUrl = llm.url.replace(/\/$/, "");
    // The WebSocket tunnel shares the same signed URL as LLM; just swap
    // the scheme to wss:// and append /tunnel.
    const wsBase = llmHttpUrl
      .replace(/^http:\/\//, "ws://")
      .replace(/^https:\/\//, "wss://");
    return {
      llmProxyUrl: llmHttpUrl,
      tunnelWsUrl: `${wsBase}/tunnel`,
      caCertPem: ca.certPem,
      // Match `NODE_EXTRA_CA_CERTS` env injected into the workspace by
      // `buildSandboxEnv`. World-writable so unprivileged sandbox users
      // (e.g. `daytona` on `apex-default:*`) can always place it.
      caCertPath: "/tmp/opencode-daytona-ca.pem",
      adminToken: this.token,
    };
  }
}
