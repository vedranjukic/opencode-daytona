# syntax=docker/dockerfile:1.7
# ---------------------------------------------------------------------------
# opencode-daytona proxy-sandbox image.
#
# Single-purpose image for the SHARED proxy sandbox. Runs the Rust
# `opencode-daytona-proxy` binary in proxy-server mode:
#   - MITM on 9340 (CONNECT + secret auth injection)
#   - LLM routes + /tunnel WS bridge on 3000 (public via signed URL)
#   - Admin on 9341 (127.0.0.1 only)
#
# Build (from the repo root):
#   # Stage the prebuilt binaries first so the Dockerfile just COPYs them:
#   npm run build:proxy
#   docker build -f images/proxy/Dockerfile -t opencode-daytona-proxy:latest .
#
# The Rust binary is statically linked against musl so the runtime base
# doesn't need a libc. We still use debian-slim for curl/certificate
# tooling (the Daytona daemon helpers are dropped in at snapshot time).
# ---------------------------------------------------------------------------

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      sudo \
    && rm -rf /var/lib/apt/lists/*

# Reuse a `daytona` user matching Daytona's default uid/gid.
RUN useradd -m daytona \
    && echo "daytona ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/91-daytona \
    && chmod 0440 /etc/sudoers.d/91-daytona

# Pick the binary matching the build arch. `npm run build:proxy` emits
# both; we select via TARGETARCH which Docker buildx sets automatically.
ARG TARGETARCH
COPY bin/opencode-daytona-proxy-linux-${TARGETARCH} /usr/local/bin/opencode-daytona-proxy
RUN chmod +x /usr/local/bin/opencode-daytona-proxy

# Default ports (overridable at runtime).
ENV MITM_PROXY_PORT=9340 \
    PROXY_PORT=3000 \
    ADMIN_PORT=9341 \
    RUST_LOG=opencode_daytona_proxy=info

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=3s \
  CMD curl -fsS http://127.0.0.1:${ADMIN_PORT}/health || exit 1

USER daytona
WORKDIR /home/daytona
ENTRYPOINT ["/usr/local/bin/opencode-daytona-proxy"]
