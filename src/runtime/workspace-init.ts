/**
 * Bring a freshly provisioned workspace sandbox to a ready state:
 *   1. Install the CA cert so the sandbox trusts the secrets MITM proxy.
 *   2. Write `.git/opencode` with the workspace ID (gist requirement).
 *   3. Start `opencode serve` under a bash restart loop in a persistent
 *      Daytona session so it outlives our local process.
 *   4. Poll the health URL until it responds.
 */

import type { SandboxInstance } from "../providers/types.js";

export const OC_PORT = 4098;
export const WORKSPACE_ROOT = "/workspace";
const SUPERVISOR_SESSION = "opencode";

export interface InitWorkspaceParams {
  sandbox: SandboxInstance;
  workspaceID: string;
  /** Raw PEM of the CA that signs the secrets proxy leaf certs. */
  caCertPem: string;
  /** HTTP(S) URL to poll for health. Loopback forwarder URL in production. */
  healthUrl?: string;
  /** Max attempts to poll `/app`. */
  maxHealthAttempts?: number;
  /** Interval between attempts, ms. */
  healthIntervalMs?: number;
}

export async function initWorkspace(p: InitWorkspaceParams): Promise<void> {
  // 1. CA cert.
  await p.sandbox.fs.uploadFile(
    Buffer.from(p.caCertPem, "utf8"),
    "/usr/local/share/ca-certificates/opencode-proxy.crt",
  );
  await p.sandbox.process.executeCommand("update-ca-certificates 2>/dev/null || true");

  // 2. Write .git/opencode.
  await p.sandbox.process.executeCommand(`mkdir -p ${WORKSPACE_ROOT}/.git`);
  await p.sandbox.fs.uploadFile(
    Buffer.from(JSON.stringify({ projectID: p.workspaceID })),
    `${WORKSPACE_ROOT}/.git/opencode`,
  );

  // 3. Persistent supervisor session.
  await p.sandbox.process.createSession(SUPERVISOR_SESSION);
  const startCmd = buildSupervisorCommand(OC_PORT);
  await p.sandbox.process.executeSessionCommand(SUPERVISOR_SESSION, {
    command: startCmd,
    async: true,
  });

  // 4. Health poll, if we were given a URL.
  if (p.healthUrl) {
    await pollHealth(p.healthUrl, p.maxHealthAttempts ?? 60, p.healthIntervalMs ?? 1000);
  }
}

function buildSupervisorCommand(port: number): string {
  // `command -v opencode` will fail on snapshots that don't have opencode.
  // The loop body installs it lazily and then re-enters the supervisor.
  return [
    "mkdir -p ~/.opencode-workspace",
    `cd ${WORKSPACE_ROOT}`,
    "while true; do",
    "  if ! command -v opencode >/dev/null 2>&1; then",
    "    npm i -g opencode-ai >> ~/.opencode-workspace/install.log 2>&1 || sleep 5;",
    "  fi;",
    `  opencode serve --port ${port} --hostname 127.0.0.1 >> ~/.opencode-workspace/serve.log 2>&1;`,
    "  sleep 1;",
    "done",
  ].join("; ");
}

async function pollHealth(url: string, maxAttempts: number, intervalMs: number): Promise<void> {
  const target = `${url.replace(/\/$/, "")}/app`;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(target);
      if (res.ok) return;
    } catch {
      /* connection refused while serve is still starting */
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`opencode serve did not become healthy at ${target}`);
}
