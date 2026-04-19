# syntax=docker/dockerfile:1.7
# ---------------------------------------------------------------------------
# opencode-daytona proxy-sandbox image.
#
# Build context must be the repo root (so we can COPY package.json, src, etc).
# The resulting image is meant to be pushed to Daytona as a snapshot and
# referenced from `daytona.proxy.snapshot` in opencode.jsonc.
#
# The image boots the proxy server (LLM reverse-proxy on :3000 + secrets
# MITM on :9350). Config is passed at sandbox-creation time via env vars
# set by `ProxyManager`:
#   OPENCODE_DAYTONA_CONFIG_B64
#   OPENCODE_DAYTONA_ADMIN_TOKEN
#   OPENCODE_DAYTONA_LLM_PORT      (optional)
#   OPENCODE_DAYTONA_SECRETS_PORT  (optional)
#
# Build:
#   docker build -f docker/proxy.Dockerfile -t opencode-daytona-proxy:latest .
# ---------------------------------------------------------------------------

# ── Stage 1: build ─────────────────────────────────────────────────────────
FROM node:22-slim AS build
WORKDIR /src

# Install ALL deps (including dev) for the build.
COPY package.json package-lock.json tsconfig.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

# Copy only what the proxy build needs.
COPY src ./src

# Emit JS into /src/dist.
RUN npx tsc -p tsconfig.json

# Prune dev deps so we copy a small production node_modules forward.
RUN --mount=type=cache,target=/root/.npm npm prune --omit=dev

# ── Stage 2: runtime ───────────────────────────────────────────────────────
FROM node:22-slim AS runtime

# Run as non-root. UID/GID mirror Daytona's convention.
RUN groupadd -r -g 1000 app && useradd -r -u 1000 -g 1000 -m app

WORKDIR /srv/opencode-daytona-proxy
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/dist ./dist
COPY --from=build /src/node_modules ./node_modules
COPY bin ./bin
RUN chmod +x ./bin/proxy-server.mjs && chown -R app:app /srv/opencode-daytona-proxy

USER app

# Ports must match defaults in src/proxy/server.ts.
EXPOSE 3000 9350

# Daytona polls TCP on these ports to decide readiness; the Node server
# starts listening within ~200ms of process start, so no HEALTHCHECK body
# is strictly required. We add one for local `docker run` ergonomics.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.OPENCODE_DAYTONA_LLM_PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "/srv/opencode-daytona-proxy/bin/proxy-server.mjs"]
