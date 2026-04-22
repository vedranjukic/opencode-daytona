#!/usr/bin/env bash
# PID-1 supervisor for the opencode-daytona `container` workspace type.
#
# Steps (all idempotent so container restarts work):
#   1. Install the host-provided CA PEM into the system trust store
#      so the MITM proxy's leaf certs validate.
#   2. Make sure the workspace root exists.
#   3. Write `.git/opencode` with the host's project id (same
#      contract as the Daytona flow).
#   4. `cd` into the workspace root and run `opencode serve` under a
#      crash-loop.
#
# Runs as root throughout: the container is ephemeral and bind-mount
# uid semantics on Docker Desktop (macOS/Windows) and rootless Docker
# (Linux) mean root-in-container ≠ root-on-host. An earlier version
# tried to `sudo --preserve-env --user=opencode` but the preserved
# HOME=/root broke opencode's `mkdir ~/.local/share/opencode` as the
# unprivileged user.

set -euo pipefail

WORKSPACE_ROOT="${OPENCODE_WORKSPACE_ROOT:-/workspace}"
CA_PATH="${OPENCODE_CA_CERT_PATH:-/mnt/opencode/ca.pem}"
SERVE_PORT="${OPENCODE_SERVE_PORT:-4098}"
SERVE_HOST="${OPENCODE_SERVE_HOST:-0.0.0.0}"
PROJECT_ID="${OPENCODE_PROJECT_ID:-}"

log() {
  echo "[opencode-entrypoint] $*" >&2
}

# 1. CA cert install (best-effort).
if [[ -f "$CA_PATH" ]]; then
  install_dst="/usr/local/share/ca-certificates/opencode-proxy.crt"
  if cp "$CA_PATH" "$install_dst" 2>/dev/null && update-ca-certificates >/dev/null 2>&1; then
    log "installed CA cert from $CA_PATH"
  else
    log "CA install skipped; NODE_EXTRA_CA_CERTS still points at $CA_PATH"
  fi
fi

# 2. Workspace root.
mkdir -p "$WORKSPACE_ROOT"

# 3. Write the host's project id. Opencode's workspace-sync replay
#    FK-joins on this, so it MUST be the host projectID and nothing
#    else (no JSON wrapping).
#
# `.git` is shadowed by an anonymous docker volume (set up by the
# container adaptor) whenever the bind-mounted workspace is a git
# worktree — so from the container's POV it's a fresh, writable
# empty directory regardless of what the host-side worktree looks
# like. `mkdir -p` guards the non-worktree case where the bind
# mount has no `.git` at all.
if [[ -n "$PROJECT_ID" ]]; then
  if mkdir -p "$WORKSPACE_ROOT/.git" 2>/dev/null; then
    printf '%s' "$PROJECT_ID" > "$WORKSPACE_ROOT/.git/opencode" 2>/dev/null || {
      log "WARN: could not write $WORKSPACE_ROOT/.git/opencode; workspace-sync may be degraded"
    }
  else
    log "WARN: $WORKSPACE_ROOT/.git not writable (bind-mounted pointer?); workspace-sync may be degraded"
  fi
fi

# Give git a globally usable safe.directory so repo paths with
# differing uid ownership don't trip "dubious ownership" checks.
git config --system --add safe.directory "$WORKSPACE_ROOT" 2>/dev/null || true
git config --system --add safe.directory '*' 2>/dev/null || true

# 4. opencode serve, restart loop.
cd "$WORKSPACE_ROOT"

while true; do
  if opencode serve --port "$SERVE_PORT" --hostname "$SERVE_HOST"; then
    log "opencode serve exited cleanly; respawning in 1s"
  else
    log "opencode serve crashed (exit $?); respawning in 1s"
  fi
  sleep 1
done
