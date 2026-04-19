# Proxy sandbox image

This directory holds the OCI image for the shared proxy sandbox referenced
by `daytona.proxy.snapshot` in `opencode.jsonc`. One proxy sandbox is
shared across every workspace created by the plugin.

## What the image contains

- Node.js 22 slim runtime
- Compiled proxy server (`dist/proxy/server.js`) + pruned runtime `node_modules`
- `/srv/opencode-daytona-proxy/bin/proxy-server.mjs` as `ENTRYPOINT`
- Exposes `:3000` (LLM reverse-proxy) and `:9350` (secrets MITM)

Runtime configuration arrives entirely via env vars set by `ProxyManager`
when it creates the sandbox — nothing is baked in.

## Build

From the **repo root** (build context must include `src/`, `package.json`,
`bin/`, `tsconfig.json`):

```bash
cd /Users/vedran/Projects/opencode-daytona
docker build -f docker/proxy.Dockerfile -t opencode-daytona-proxy:latest .
```

Quick local sanity check — it should listen on `:3000` and `:9350` but fail
the health check because we haven't supplied a real config:

```bash
docker run --rm -it \
  -e OPENCODE_DAYTONA_CONFIG_B64="$(printf '%s' '{"keys":{},"secrets":[],"ca":{"certPem":"","keyPem":""},"adminToken":"t"}' | base64)" \
  -e OPENCODE_DAYTONA_ADMIN_TOKEN=t \
  -p 3000:3000 -p 9350:9350 \
  opencode-daytona-proxy:latest
# in another terminal:
curl -s http://127.0.0.1:3000/health   # -> "ok"
```

## Push to Daytona and register as a snapshot

Daytona accepts any OCI image reachable by their infrastructure. There are
two common paths.

### Via Docker Hub / ghcr.io (public or with pull creds in Daytona)

```bash
docker tag opencode-daytona-proxy:latest <registry>/<org>/opencode-daytona-proxy:latest
docker push <registry>/<org>/opencode-daytona-proxy:latest
```

Then in Daytona (UI: *Snapshots → Create snapshot*, or via their CLI) point
at that image tag. Give the snapshot a name (e.g. `opencode-daytona-proxy`)
and reference it in `opencode.jsonc`:

```jsonc
"daytona": {
  "proxy": {
    "sandboxName": "opencode-proxy-shared",
    "snapshot": "opencode-daytona-proxy"
  }
}
```

### Via the Daytona CLI directly

If you have the Daytona CLI installed and authenticated:

```bash
# Push and create snapshot in one step (exact flags depend on your CLI version)
daytona snapshot create opencode-daytona-proxy --image <registry>/<org>/opencode-daytona-proxy:latest
```

Check their docs for the canonical flag names in your installed CLI.

## Rebuild after code changes

Any change to `src/proxy/**` requires rebuilding and re-pushing the image,
then deleting the running proxy sandbox (default name
`opencode-proxy-shared`) so `ProxyManager.ensureRunning()` recreates it
from the new snapshot on the next workspace create.

## Size target

The final image is ~180 MB (pruned `node_modules` + node:22-slim).
Switching to `node:22-alpine` drops it to ~95 MB but requires adjusting
for musl; not worth the compat risk for v1.
