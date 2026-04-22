/**
 * Shared environment-variable composer for workspace adaptors.
 *
 * Both the Daytona and the local-container paths want the same
 * OpenCode-facing env shape: HTTPS_PROXY / HTTP_PROXY pointed at an
 * HTTP proxy, ANTHROPIC_BASE_URL / OPENAI_BASE_URL pointed at an LLM
 * reverse-proxy, NODE_EXTRA_CA_CERTS pointed at a trust-store file,
 * and placeholder entries for every configured secret. The only
 * difference is *where* those URLs point:
 *
 *   - Daytona: HTTPS_PROXY at the in-sandbox tunnel-client on
 *     `127.0.0.1:<tunnel-port>`, LLM proxy at the shared sandbox's
 *     signed preview URL.
 *   - Container (local): HTTPS_PROXY + LLM proxy both at the
 *     host-side rust-proxy daemon, reached via the runtime-specific
 *     host-gateway hostname.
 */

import type { DaytonaPluginConfig, Secret } from "./config.js";

export interface WorkspaceEnvParams {
  workspaceId: string;
  config: DaytonaPluginConfig["daytona"];
  /**
   * Full HTTP(S) URL the workspace should set `HTTPS_PROXY` /
   * `HTTP_PROXY` to. Everything TLS from the workspace goes through
   * this.
   */
  httpProxyUrl: string;
  /**
   * Base URL the workspace should hit for LLM reverse-proxying.
   * `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` are derived by appending
   * `/llm-proxy/<provider>/v1`.
   */
  llmProxyBaseUrl: string;
  /**
   * Bearer token the workspace uses as its LLM API key. The proxy
   * matches this against `PROXY_AUTH_TOKEN` and swaps in the real
   * provider key server-side.
   */
  adminToken: string;
  /**
   * Absolute path *inside the workspace* to the CA PEM that signs
   * the MITM proxy's leaf certs. Must match what
   * `NODE_EXTRA_CA_CERTS` references.
   */
  caCertPath: string;
}

/**
 * Build the workspace-side env var map. Call sites copy this directly
 * into their runtime's container/sandbox creation payload.
 */
export function buildWorkspaceEnv(p: WorkspaceEnvParams): Record<string, string> {
  const llmBase = p.llmProxyBaseUrl.replace(/\/$/, "");

  // The LLM proxy runs on plain HTTP. HTTP_PROXY would otherwise
  // redirect the workspace's LLM calls through the MITM proxy (which
  // only understands HTTPS CONNECT tunneling), returning 502 with an
  // empty body and no useful logs. Bypass it by listing the LLM
  // host (and proxy host, which lives on the same gateway) in
  // NO_PROXY. Also bypass the HTTP proxy itself by its host — some
  // HTTP clients treat `HTTP_PROXY` paths as "proxy my own
  // requests" and end up in a self-loop otherwise.
  const noProxyExtras = new Set<string>();
  for (const url of [p.httpProxyUrl, p.llmProxyBaseUrl]) {
    const host = safeHost(url);
    if (host) noProxyExtras.add(host);
  }
  const noProxy = [
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
    "::1",
    ...noProxyExtras,
  ].join(",");

  const env: Record<string, string> = {
    OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
    OPENCODE_WORKSPACE_ID: p.workspaceId,
    HTTPS_PROXY: p.httpProxyUrl,
    HTTP_PROXY: p.httpProxyUrl,
    NO_PROXY: noProxy,
    // lower-case duplicates so tools that only check one case
    // (curl, requests, some rust crates) still see the bypass list.
    no_proxy: noProxy,
    NODE_EXTRA_CA_CERTS: p.caCertPath,
  };

  // LLM provider routing: anthropic/openai SDKs send their API key as
  // the placeholder value; the proxy's `/llm-proxy/*` route checks it
  // matches `PROXY_AUTH_TOKEN` and swaps in the real key server-side.
  //
  // The `/v1` suffix is mandatory: opencode's providers use the AI SDK
  // (`@ai-sdk/anthropic`, `@ai-sdk/openai`) which hits the baseURL with
  // relative paths like `/messages` and `/chat/completions` — the
  // baseURL *must* already include the API version segment.
  if (p.config.providers.anthropic) {
    env.ANTHROPIC_BASE_URL = `${llmBase}/llm-proxy/anthropic/v1`;
    env.ANTHROPIC_API_KEY = p.adminToken;
  }
  if (p.config.providers.openai) {
    env.OPENAI_BASE_URL = `${llmBase}/llm-proxy/openai/v1`;
    env.OPENAI_API_KEY = p.adminToken;
  }

  for (const secret of p.config.secrets) {
    if (!(secret.name in env)) env[secret.name] = placeholderSecret(secret);
  }

  return env;
}

export function placeholderSecret(secret: Secret): string {
  return `opencode-daytona-placeholder-${secret.name}`;
}

/**
 * Human-readable default name for a workspace when the user didn't
 * supply one. Shared between the Daytona adaptor (sandbox name) and
 * the container adaptor (container name).
 */
export function defaultWorkspaceName(id: string, branch: string | null): string {
  const tail = id.split("-").slice(-1)[0]?.slice(0, 6) ?? "wk";
  return branch ? `${branch}-${tail}` : `workspace-${tail}`;
}

/**
 * Extract a host (no port) from a URL. Returns null for anything
 * that doesn't parse as a URL so callers can skip it without
 * throwing.
 */
function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}
