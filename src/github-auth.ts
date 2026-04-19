/**
 * Helpers for funneling a GitHub personal access token through the
 * existing `secrets` / MITM pipeline.
 *
 * The proxy binary already strips outgoing `Authorization` headers on
 * MITM'd secret domains and replaces them with `build_auth_header(secret)`.
 * For GitHub that means we just need to emit a `basic` secret whose
 * value is `x-access-token:<PAT>` — the same encoding codeany uses and
 * the canonical form GitHub accepts for PAT-over-HTTPS.
 *
 * With the synthesized entries present on `cfg.secrets`, downstream code
 * does the rest automatically:
 *   - `buildSandboxEnv` injects `GITHUB_TOKEN=<placeholder>` into the
 *     workspace so `gh` / CI tools see a non-empty value.
 *   - `startLocalProxy` registers `github.com` / `api.github.com` as
 *     tunnel-routed domains.
 *   - `ProxyManager.pushConfig` forwards the real value to the shared
 *     proxy's admin endpoint.
 *   - The Rust MITM overwrites `Authorization` on outgoing requests
 *     with `Basic base64(x-access-token:<PAT>)`.
 */

import type { Secret } from "./config.js";

const GITHUB_DOMAINS = ["github.com", "api.github.com"] as const;

/**
 * Build the synthesized GitHub secrets to merge into `cfg.secrets`.
 *
 * - Returns an empty array when no token is configured.
 * - Skips any domain the user has already configured explicitly — their
 *   declaration wins, even if its `authType` / `value` differs from
 *   what we would have emitted.
 */
export function synthesizeGithubSecrets(
  token: string | undefined,
  existing: Secret[],
): Secret[] {
  if (!token) return [];
  const claimed = new Set(existing.map((s) => s.domain));
  const out: Secret[] = [];
  for (const domain of GITHUB_DOMAINS) {
    if (claimed.has(domain)) continue;
    out.push({
      name: "GITHUB_TOKEN",
      domain,
      authType: "basic",
      value: `x-access-token:${token}`,
    });
  }
  return out;
}
