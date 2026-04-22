# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# opencode-daytona local workspace base image.
#
# Built for the `container` workspace type (Docker / Apple Container),
# NOT for Daytona sandboxes. Key differences from
# `images/workspace/Dockerfile`:
#
#   * No pre-baked `opencode-daytona-proxy` — the local workspace type
#     runs the rust-proxy on the HOST, not inside the container.
#   * No Daytona daemon — there's no Daytona to talk to.
#   * ENTRYPOINT is a PID-1 supervisor script (via tini) that installs
#     the host-provided CA PEM, waits for the bind-mounted worktree,
#     and runs `opencode serve` in a crash-loop.
#
# Defaults chosen to match the plugin:
#   * `OPENCODE_WORKSPACE_ROOT=/workspace` — the worktree bind-mount
#     target. Override via env if the plugin's
#     `container.workspaceRoot` is set to something else.
#   * `OPENCODE_CA_CERT_PATH=/mnt/opencode/ca.pem` — where the host's
#     bind-mounted CA PEM appears. The entrypoint installs it into
#     the system trust store before starting opencode serve.
#   * `OPENCODE_SERVE_PORT=4098` — matches `OC_PORT` in the plugin.
#
# Build:
#   docker build -f images/workspace-local/Dockerfile \
#     -t opencode/workspace:latest .
# ---------------------------------------------------------------------------

FROM node:22-bookworm

# ── System packages ────────────────────────────────────────────────────────
RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      curl \
      ca-certificates \
      tini \
      ripgrep \
      jq \
      openssh-client \
      python3 \
      python3-pip \
      python3-venv \
      sudo \
    && rm -rf /var/lib/apt/lists/*

# ── opencode-ai ────────────────────────────────────────────────────────────
# Runs as root inside the ephemeral container. Bind-mount uid mapping
# (Docker Desktop / rootless Docker) keeps host-side ownership sane.
ARG OPENCODE_VERSION=1.14.18
RUN npm install -g opencode-ai@${OPENCODE_VERSION}

# ── Entrypoint supervisor ──────────────────────────────────────────────────
COPY images/workspace-local/entrypoint.sh /usr/local/bin/opencode-entrypoint
RUN chmod +x /usr/local/bin/opencode-entrypoint

ENV OPENCODE_WORKSPACE_ROOT=/workspace \
    OPENCODE_CA_CERT_PATH=/mnt/opencode/ca.pem \
    OPENCODE_SERVE_PORT=4098 \
    OPENCODE_SERVE_HOST=0.0.0.0

EXPOSE 4098

# tini as PID-1 for clean signal forwarding; it then execs our
# supervisor script which handles CA install + `opencode serve`
# restart-loop.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/opencode-entrypoint"]
