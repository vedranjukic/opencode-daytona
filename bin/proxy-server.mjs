#!/usr/bin/env node
/**
 * Entrypoint for the proxy sandbox. Imports the built proxy server and
 * runs `main()`. Fails loudly if any required env var is missing.
 *
 * Required env:
 *   OPENCODE_DAYTONA_CONFIG_B64   base64 JSON { keys, secrets, ca, adminToken }
 *   OPENCODE_DAYTONA_ADMIN_TOKEN  bearer token for /admin/config (also in config blob)
 * Optional env:
 *   OPENCODE_DAYTONA_LLM_PORT     default 3000
 *   OPENCODE_DAYTONA_SECRETS_PORT default 9350
 */

import { main } from "../dist/proxy/server.js";

main().catch((err) => {
  console.error("[opencode-daytona] proxy server failed:", err);
  process.exit(1);
});
