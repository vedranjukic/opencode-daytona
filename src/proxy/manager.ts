/**
 * Lazy, shared proxy-sandbox lifecycle manager.
 *
 * Given a SandboxProvider, `ensureRunning()` will:
 *   - list sandboxes and find the one named `daytona.proxy.sandboxName`;
 *   - provision it if missing (snapshot from config, labels.role="proxy");
 *   - start it if stopped;
 *   - push the current LLM keys + secrets into it via env vars at creation
 *     time, or through the admin endpoint afterwards.
 *
 * Returns the URLs for the LLM proxy and secrets proxy ports together
 * with the CA cert PEM (so workspace sandboxes can trust the MITM).
 */

import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import type {
  SandboxInstance,
  SandboxProvider,
} from "../providers/types.js";
import type { DaytonaPluginConfig } from "../config.js";
import { loadOrCreateCa, defaultCacheDir, type CaPair } from "./ca.js";

export interface ProxyEndpoints {
  /** Public-reachable HTTP(S) URL of the LLM proxy, e.g. https://preview.../ */
  llmProxyUrl: string;
  /** Public-reachable HTTPS proxy URL for HTTPS_PROXY env var. */
  secretsProxyUrl: string;
  caCertPem: string;
  caCertPath: string;
}

export interface ProxyManagerOptions {
  provider: SandboxProvider;
  config: DaytonaPluginConfig["daytona"];
  /** Override cache dir for CA generation (tests). */
  cacheDir?: string;
  /** Whether to actually upload bootstrap script + bind proxy ports (skipped in tests). */
  bootstrap?: boolean;
}

const LLM_PORT = 3000;
const SECRETS_PORT = 9350;
const SIGNED_URL_TTL_SECS = 86_400; // 24 h (Daytona max)

export class ProxyManager {
  private readonly opts: ProxyManagerOptions;
  private inflight: Promise<ProxyEndpoints> | null = null;
  private current: { sandbox: SandboxInstance; endpoints: ProxyEndpoints } | null = null;
  private adminToken: string;

  constructor(opts: ProxyManagerOptions) {
    this.opts = { bootstrap: false, ...opts };
    this.adminToken = `adm-${randomBytes(24).toString("hex")}`;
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

  private async doEnsure(): Promise<ProxyEndpoints> {
    const ca = loadOrCreateCa(this.opts.cacheDir);
    const existing = await this.findExisting();

    let sandbox: SandboxInstance;
    if (!existing) {
      sandbox = await this.provision(ca);
    } else {
      sandbox = existing;
      if (existing.state === "stopped") {
        await existing.start();
      }
    }

    const endpoints = await this.resolveEndpoints(sandbox, ca);

    if (this.opts.bootstrap) {
      await this.pushConfig(endpoints, ca);
    }

    this.current = { sandbox, endpoints };
    return endpoints;
  }

  private async findExisting(): Promise<SandboxInstance | null> {
    const list = await this.opts.provider.list();
    for (const sbx of list) {
      if (sbx.name === this.opts.config.proxy.sandboxName) return sbx;
      if (sbx.labels?.role === "proxy" && sbx.labels["proxy.name"] === this.opts.config.proxy.sandboxName)
        return sbx;
    }
    return null;
  }

  private async provision(ca: CaPair): Promise<SandboxInstance> {
    const envVars: Record<string, string> = {
      OPENCODE_DAYTONA_ADMIN_TOKEN: this.adminToken,
      OPENCODE_DAYTONA_LLM_PORT: String(LLM_PORT),
      OPENCODE_DAYTONA_SECRETS_PORT: String(SECRETS_PORT),
      OPENCODE_DAYTONA_CONFIG_B64: Buffer.from(
        JSON.stringify({
          keys: {
            anthropic: this.opts.config.providers.anthropic?.apiKey,
            openai: this.opts.config.providers.openai?.apiKey,
          },
          secrets: this.opts.config.secrets,
          ca,
          adminToken: this.adminToken,
        }),
      ).toString("base64"),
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
    const secrets = await sandbox.getSignedPreviewUrl(SECRETS_PORT, SIGNED_URL_TTL_SECS);
    return {
      llmProxyUrl: llm.url.replace(/\/$/, ""),
      secretsProxyUrl: secrets.url.replace(/\/$/, ""),
      caCertPem: ca.certPem,
      caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
    };
  }

  private async pushConfig(endpoints: ProxyEndpoints, ca: CaPair): Promise<void> {
    const body = {
      keys: {
        anthropic: this.opts.config.providers.anthropic?.apiKey,
        openai: this.opts.config.providers.openai?.apiKey,
      },
      secrets: this.opts.config.secrets,
    };
    try {
      const res = await fetch(`${endpoints.llmProxyUrl}/admin/config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.adminToken}`,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        // Non-fatal — the sandbox will still work from its boot env vars.
        // Callers can surface this via logging.
      }
    } catch {
      /* ignore — bootstrap fallback from env vars is the safety net */
    }
  }
}
