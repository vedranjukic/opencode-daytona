/**
 * Entry point that runs INSIDE the proxy sandbox.
 *
 * Bundled at build time and uploaded by `ProxyManager` on first use.
 * Responsibilities:
 *   - Accept an admin config payload (provider keys + secrets + CA) from
 *     the control plane over a signed admin endpoint.
 *   - Start the LLM reverse-proxy on :3000.
 *   - Start the secrets MITM on :9350.
 *   - Expose `/health` for the control plane to poll.
 *
 * Config arrives via the env vars `OPENCODE_DAYTONA_CONFIG_B64` (JSON base64)
 * and `OPENCODE_DAYTONA_ADMIN_TOKEN` (HMAC bearer). Optionally a reloadable
 * HTTP endpoint `POST /admin/config` lets the control plane refresh keys
 * without restarting the sandbox.
 */

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Buffer } from "node:buffer";
import { makeLlmProxyHandler, type LlmProxyProviderKeys } from "./llm-proxy.js";
import { startSecretsProxy } from "./secrets-proxy.js";
import type { Secret } from "../config.js";
import type { CaPair } from "./ca.js";

const LLM_PORT = Number(process.env.OPENCODE_DAYTONA_LLM_PORT ?? 3000);
const SECRETS_PORT = Number(process.env.OPENCODE_DAYTONA_SECRETS_PORT ?? 9350);

interface RuntimeConfig {
  keys: LlmProxyProviderKeys;
  secrets: Secret[];
  ca: CaPair;
  adminToken: string;
}

export async function main(): Promise<void> {
  const cfg = loadConfigFromEnv();

  const llmHandler = makeLlmProxyHandler({ keys: () => cfg.keys });
  const adminHandler = makeAdminHandler(cfg);

  const llmServer = createServer((req, res) => {
    if ((req.url ?? "/").startsWith("/admin/")) {
      adminHandler(req, res);
      return;
    }
    if ((req.url ?? "/") === "/health") {
      res.writeHead(200);
      res.end("ok");
      return;
    }
    llmHandler(req, res);
  });
  await new Promise<void>((r) => llmServer.listen(LLM_PORT, "0.0.0.0", r));
  console.log(`[opencode-daytona] llm-proxy listening on :${LLM_PORT}`);

  const secrets = await startSecretsProxy({
    ca: cfg.ca,
    secrets: () => cfg.secrets,
    port: SECRETS_PORT,
  });
  console.log(`[opencode-daytona] secrets-proxy listening on :${secrets.port}`);
}

function loadConfigFromEnv(): RuntimeConfig {
  const b64 = process.env.OPENCODE_DAYTONA_CONFIG_B64;
  if (!b64) throw new Error("OPENCODE_DAYTONA_CONFIG_B64 is required");
  const raw = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  return {
    keys: raw.keys ?? {},
    secrets: raw.secrets ?? [],
    ca: raw.ca,
    adminToken: process.env.OPENCODE_DAYTONA_ADMIN_TOKEN ?? raw.adminToken ?? "",
  };
}

function makeAdminHandler(cfg: RuntimeConfig) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const token = req.headers["authorization"];
    if (!token || token !== `Bearer ${cfg.adminToken}`) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    if (req.method !== "POST" || req.url !== "/admin/config") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.keys) cfg.keys = body.keys;
      if (body.secrets) cfg.secrets = body.secrets;
      res.writeHead(200);
      res.end("ok");
    } catch (err: any) {
      res.writeHead(400);
      res.end(err.message);
    }
  };
}

// Auto-start when executed directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[opencode-daytona] proxy server failed:", err);
    process.exit(1);
  });
}
