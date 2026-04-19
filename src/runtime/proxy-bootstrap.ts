/**
 * In-workspace launch of the Rust `opencode-daytona-proxy` binary in
 * tunnel-client mode.
 *
 * Steps:
 *   1. Pick a binary for the sandbox's CPU architecture. If a pre-baked
 *      `/usr/local/bin/opencode-daytona-proxy` exists (see
 *      `docker/workspace.Dockerfile`) we reuse it; otherwise upload the
 *      bundled prebuilt musl binary from the npm package into
 *      `~/.opencode-daytona/proxy` and `chmod +x`.
 *   2. Start it in a persistent Daytona supervisor session with the
 *      tunnel-client env vars baked in (TUNNEL_ENDPOINT_URL,
 *      TUNNEL_CLIENT_PORT, SECRET_DOMAINS).
 *   3. Wait for the proxy's listen port to accept connections. The poll
 *      runs INSIDE the sandbox via `executeCommand` — the host's
 *      127.0.0.1 doesn't see the sandbox's ports.
 *
 * Callers wire this in *before* `opencode serve` starts so all outbound
 * HTTPS traffic from the workspace immediately flows through our filter.
 */

import type { SandboxInstance } from "../providers/types.js";
import { shellEscape } from "./shell.js";
import { resolveProxyBinary } from "./proxy-binary.js";

/** Default port the tunnel-client listens on (HTTP proxy for the workspace). */
export const TUNNEL_CLIENT_PORT = 9339;
const SUPERVISOR_SESSION = "proxy";

export interface StartLocalProxyParams {
  sandbox: SandboxInstance;
  /** Comma-separated secret domains that should tunnel (match on exact + `*.suffix`). */
  secretDomains: string[];
  /** WebSocket endpoint on the shared proxy sandbox, typically `wss://<signed>/tunnel`. */
  tunnelWsUrl: string;
  /** Port to bind the tunnel client on inside the sandbox. Default 9339. */
  port?: number;
  /** Optional override of health-poll shape (for tests). */
  healthPoll?: { maxAttempts?: number; intervalMs?: number };
}

export async function startLocalProxy(p: StartLocalProxyParams): Promise<{
  binaryPath: string;
  /** URL the workspace env should point HTTPS_PROXY at. */
  proxyUrl: string;
}> {
  const port = p.port ?? TUNNEL_CLIENT_PORT;
  const binaryPath = await resolveProxyBinary(p.sandbox);

  try {
    await p.sandbox.process.createSession(SUPERVISOR_SESSION);
  } catch (err) {
    // Re-creating an existing Daytona session throws "conflict: session
    // already exists". Swallow that; we still append our supervisor
    // command below.
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(msg)) throw err;
  }
  const script = buildLaunchScript({
    binaryPath,
    tunnelWsUrl: p.tunnelWsUrl,
    secretDomains: p.secretDomains,
    port,
  });
  await p.sandbox.process.executeSessionCommand(SUPERVISOR_SESSION, {
    command: `bash -lc ${shellEscape(script)}`,
    async: true,
  });

  if ((p.healthPoll?.maxAttempts ?? 30) > 0) {
    await waitForPortInSandbox(p.sandbox, port, {
      maxAttempts: p.healthPoll?.maxAttempts ?? 30,
      intervalMs: p.healthPoll?.intervalMs ?? 500,
    });
  }

  return { binaryPath, proxyUrl: `http://127.0.0.1:${port}` };
}

/**
 * Poll a TCP port inside the sandbox until it accepts connections. Uses
 * bash's `/dev/tcp` pseudo-device so we don't depend on `nc`/`curl`/`ss`
 * being present in the snapshot. `bash` ships with every Daytona base
 * image we've seen.
 */
async function waitForPortInSandbox(
  sandbox: SandboxInstance,
  port: number,
  opts: { maxAttempts: number; intervalMs: number },
): Promise<void> {
  const script =
    `for i in $(seq 1 ${opts.maxAttempts}); do ` +
    `  (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && exit 0; ` +
    `  sleep ${(opts.intervalMs / 1000).toFixed(3)}; ` +
    `done; exit 1`;
  const r = await sandbox.process.executeCommand(`bash -c ${shellEscape(script)}`);
  if ((r.exitCode ?? 0) !== 0) {
    throw new Error(
      `opencode-daytona-proxy (tunnel-client) did not start listening on 127.0.0.1:${port} inside the sandbox`,
    );
  }
}

interface LaunchScriptParams {
  binaryPath: string;
  tunnelWsUrl: string;
  secretDomains: string[];
  port: number;
}

function buildLaunchScript(p: LaunchScriptParams): string {
  // Supervisor loop: restart if the binary exits, log to
  // ~/.opencode-daytona/proxy.log. Env-only; no CLI flags.
  return `
set -e
mkdir -p "$HOME/.opencode-daytona"
LOG="$HOME/.opencode-daytona/proxy.log"
export TUNNEL_ENDPOINT_URL=${shellEscape(p.tunnelWsUrl)}
export TUNNEL_CLIENT_PORT=${p.port}
export SECRET_DOMAINS=${shellEscape(p.secretDomains.join(","))}
export RUST_LOG=opencode_daytona_proxy=info
while true; do
  ${shellEscape(p.binaryPath)} >> "$LOG" 2>&1
  echo "[proxy] exited at $(date -u +%FT%TZ), restarting in 1s" >> "$LOG"
  sleep 1
done
`;
}
