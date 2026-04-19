/**
 * HTTP reverse proxy for LLM providers.
 *
 * Workspace sandboxes receive env vars like:
 *   ANTHROPIC_BASE_URL=https://<proxy>/anthropic
 *   ANTHROPIC_API_KEY=<placeholder>
 *
 * The proxy strips the placeholder, injects the real API key, and forwards
 * to the upstream. Only the provider paths defined in PROVIDER_CONFIG are
 * forwarded; anything else returns 404.
 */

import {
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { URL } from "node:url";
import { Buffer } from "node:buffer";

export interface LlmProxyProviderKeys {
  anthropic?: string;
  openai?: string;
}

interface ProviderRoute {
  prefix: string;
  upstreamBase: string;
  keyHeader: string;
  /** Format for the auth header value; `<KEY>` is substituted. */
  keyFormat: string;
  /** Extra headers to always set. */
  extra?: Record<string, string>;
}

const PROVIDER_ROUTES: Record<keyof LlmProxyProviderKeys, ProviderRoute> = {
  anthropic: {
    prefix: "/anthropic",
    upstreamBase: "https://api.anthropic.com",
    keyHeader: "x-api-key",
    keyFormat: "<KEY>",
    extra: { "anthropic-version": "2023-06-01" },
  },
  openai: {
    prefix: "/openai",
    upstreamBase: "https://api.openai.com",
    keyHeader: "authorization",
    keyFormat: "Bearer <KEY>",
  },
};

export function makeLlmProxyHandler(opts: {
  keys: () => LlmProxyProviderKeys;
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://internal");
    const route = findRoute(url.pathname);
    if (!route) {
      res.writeHead(404);
      res.end("unknown provider");
      return;
    }
    const { provider, cfg } = route;
    const key = opts.keys()[provider];
    if (!key) {
      res.writeHead(500);
      res.end(`no api key configured for provider "${provider}"`);
      return;
    }

    const upstreamPath = url.pathname.slice(cfg.prefix.length) || "/";
    const upstream = new URL(upstreamPath + url.search, cfg.upstreamBase);

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const low = k.toLowerCase();
      if (low === "host" || low === "authorization" || low === "x-api-key")
        continue;
      headers[k] = v as any;
    }
    headers[cfg.keyHeader] = cfg.keyFormat.replace("<KEY>", key);
    headers["host"] = upstream.host;
    if (cfg.extra) for (const [k, v] of Object.entries(cfg.extra)) headers[k] = v;

    const up = httpsRequest(
      {
        method: req.method,
        hostname: upstream.hostname,
        port: upstream.port || 443,
        path: upstream.pathname + upstream.search,
        headers,
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers as any);
        r.pipe(res);
      },
    );
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(`upstream error: ${err.message}`);
    });
    req.pipe(up);
  };
}

function findRoute(pathname: string): { provider: keyof LlmProxyProviderKeys; cfg: ProviderRoute } | null {
  for (const [provider, cfg] of Object.entries(PROVIDER_ROUTES) as Array<
    [keyof LlmProxyProviderKeys, ProviderRoute]
  >) {
    if (pathname === cfg.prefix || pathname.startsWith(cfg.prefix + "/")) {
      return { provider, cfg };
    }
  }
  return null;
}
