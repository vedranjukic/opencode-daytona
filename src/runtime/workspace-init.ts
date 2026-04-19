/**
 * Bring a freshly provisioned workspace sandbox to a ready state:
 *   1. Install the CA cert so the sandbox trusts the secrets MITM proxy.
 *   2. Write `.git/opencode` with the workspace ID (gist requirement).
 *   3. Start `opencode serve` under a bash restart loop in a persistent
 *      Daytona session so it outlives our local process.
 *   4. Poll the health URL until it responds.
 */

import type { SandboxInstance } from "../providers/types.js";
import { pollHealth, shellEscape } from "./shell.js";

export const OC_PORT = 4098;
/**
 * Default workspace root path. The effective path is resolved from
 * `daytona.workspace.root` in the plugin config (see `src/config.ts`)
 * and passed through `createImpl → initWorkspace` — this export is kept
 * for tests and backwards compatibility with external callers only.
 */
export const WORKSPACE_ROOT = "/home/daytona/workspace";
const SUPERVISOR_SESSION = "opencode";

export interface InitWorkspaceParams {
  sandbox: SandboxInstance;
  workspaceID: string;
  /**
   * Opencode project id from the host (`WorkspaceInfo.projectID`). Gets
   * written into the sandbox's `.git/opencode` so the sandbox's opencode
   * treats the directory as the SAME project the host knows about. Must
   * match exactly — if it doesn't, opencode's workspace-sync service
   * fails to replay session events with "FOREIGN KEY constraint failed"
   * because the sandbox's sqlite has no project row with the host's id.
   */
  projectID: string;
  /** Raw PEM of the CA that signs the secrets proxy leaf certs. */
  caCertPem: string;
  /**
   * Absolute path inside the sandbox to write the CA cert to. Must
   * match what the sandbox env's `NODE_EXTRA_CA_CERTS` variable points
   * at so node processes actually trust it at runtime.
   */
  caCertPath: string;
  /** HTTP(S) URL to poll for health. Loopback forwarder URL in production. */
  healthUrl?: string;
  /** Max attempts to poll `/app`. */
  maxHealthAttempts?: number;
  /** Interval between attempts, ms. */
  healthIntervalMs?: number;
  /** Absolute path to the workspace root inside the sandbox. */
  workspaceRoot?: string;
}

export async function initWorkspace(p: InitWorkspaceParams): Promise<void> {
  const root = p.workspaceRoot ?? WORKSPACE_ROOT;

  // 1. CA cert. Upload to the user-writable `caCertPath` first (that's
  //    what node processes will actually read via `NODE_EXTRA_CA_CERTS`),
  //    then best-effort copy into the system-wide trust store for
  //    non-node tools. Both the copy and `update-ca-certificates`
  //    silently skip when we lack sudo — node is the only consumer that
  //    matters for opencode.
  await p.sandbox.fs.uploadFile(Buffer.from(p.caCertPem, "utf8"), p.caCertPath);
  await p.sandbox.process.executeCommand(
    `sudo -n cp ${p.caCertPath} /usr/local/share/ca-certificates/opencode-proxy.crt 2>/dev/null ` +
      `&& sudo -n update-ca-certificates 2>/dev/null ` +
      `|| true`,
  );

  // 2. Write .git/opencode with the HOST's project id (not the workspace
  //    id) so the sandbox's opencode binds this directory to the same
  //    project the host knows. Required for workspace-sync event replay
  //    to pass the session.project_id FK.
  //
  //    NOTE: opencode reads this file as RAW TEXT and stores the whole
  //    contents verbatim as `project.id`. Wrapping it in JSON like
  //    `{"projectID": "…"}` would write the literal JSON string into the
  //    DB and break the FK. Just the id, no surrounding structure.
  await p.sandbox.process.executeCommand(`mkdir -p ${root}/.git`);
  await p.sandbox.fs.uploadFile(
    Buffer.from(p.projectID, "utf8"),
    `${root}/.git/opencode`,
  );

  // 3. Persistent supervisor session.
  await p.sandbox.process.createSession(SUPERVISOR_SESSION);
  const startCmd = buildSupervisorCommand(OC_PORT, root);
  await p.sandbox.process.executeSessionCommand(SUPERVISOR_SESSION, {
    command: startCmd,
    async: true,
  });

  // 4. Health poll, if we were given a URL. `/config` is a cheap always-
  //    200 endpoint on every opencode version we care about (1.3 →
  //    1.14+). `/health` and `/app` don't exist; `/project/current` also
  //    works but is session-ful.
  if (p.healthUrl) {
    const target = `${p.healthUrl.replace(/\/$/, "")}/config`;
    await pollHealth(target, {
      maxAttempts: p.maxHealthAttempts ?? 60,
      intervalMs: p.healthIntervalMs ?? 1000,
      label: "opencode serve",
    });
  }
}

/**
 * Supervisor script run inside the sandbox as a detached Daytona session.
 *
 * Responsibilities:
 *  - Ensure an opencode new enough for `experimental_workspace` is on
 *    PATH (some Daytona snapshots bake in old versions like 1.3.14).
 *  - Keep `opencode serve` running on loopback:$port in a crash-loop.
 *
 * Emitted as a single-line `bash -c '…'` string because Daytona's
 * `executeSessionCommand` runs each command through `sh -c` — joining
 * multi-line shell constructs with "; " here would produce `;;`-style
 * syntax errors that silently kill the session.
 */
function buildSupervisorCommand(port: number, root: string): string {
  const script = `
set -e
mkdir -p "$HOME/.opencode-workspace"
LOGS="$HOME/.opencode-workspace"
cd "${root}"

have_current_opencode() {
  command -v opencode >/dev/null 2>&1 || return 1
  # Require >= 1.14.0 — anything older predates experimental workspaces
  # and will be ignored by the host session anyway.
  local v major minor
  v=$(opencode --version 2>/dev/null | head -1 | tr -d ' v')
  IFS=. read -r major minor _ <<EOF
$v
EOF
  [ "\${major:-0}" -gt 1 ] || { [ "\${major:-0}" -eq 1 ] && [ "\${minor:-0}" -ge 14 ]; }
}

if ! have_current_opencode; then
  echo "[supervisor] installing opencode-ai@latest" >> "$LOGS/install.log"
  npm i -g opencode-ai@latest >> "$LOGS/install.log" 2>&1 || true
  # Some snapshots use nvm with a non-default prefix — retry with
  # --prefix=$HOME/.npm-global if the global install failed.
  if ! have_current_opencode; then
    echo "[supervisor] retrying with HOME prefix" >> "$LOGS/install.log"
    npm --prefix="$HOME/.npm-global" i -g opencode-ai@latest >> "$LOGS/install.log" 2>&1 || true
    export PATH="$HOME/.npm-global/bin:$PATH"
  fi
fi

while true; do
  opencode serve --port ${port} --hostname 127.0.0.1 >> "$LOGS/serve.log" 2>&1
  echo "[supervisor] opencode serve exited at $(date -u +%FT%TZ), restarting in 1s" >> "$LOGS/serve.log"
  sleep 1
done
`;
  return `bash -lc ${shellEscape(script)}`;
}

