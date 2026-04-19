# Shared proxy image

Single-purpose image for the **shared proxy sandbox** — one sandbox
backs every workspace, running the Rust `opencode-daytona-proxy` binary
in proxy-server mode (MITM on 9340, LLM/tunnel on 3000, admin on 9341).

Required for any multi-workspace setup. Referenced from `opencode.jsonc`
as `daytona.proxy.snapshot`.

## Prereqs — build the Rust binary first

The Dockerfile `COPY`s prebuilt Linux musl binaries out of `../../bin/`.
Produce them once before the Docker build:

```bash
# macOS prereqs:
brew tap messense/macos-cross-toolchains
brew install \
  messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
  messense/macos-cross-toolchains/aarch64-unknown-linux-musl
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl

# Then from the repo root:
npm run build:proxy
ls bin/opencode-daytona-proxy-linux-*   # amd64 + arm64, ~6 MB each
```

The binaries are statically linked against musl so the container base
needs no libc. They also run directly on any Linux sandbox via
`sandbox.fs.uploadFile` (see `src/runtime/proxy-bootstrap.ts`).

## Build

```bash
cd /Users/vedran/Projects/opencode-daytona
docker build -f images/proxy/Dockerfile -t opencode-daytona-proxy:latest .
```

For multi-arch sandboxes:

```bash
docker buildx build -f images/proxy/Dockerfile \
  --platform linux/amd64,linux/arm64 \
  -t <registry>/<org>/opencode-daytona-proxy:latest --push .
```

## Local sanity check

```bash
docker run --rm -it \
  -e PROXY_AUTH_TOKEN=test \
  -e CA_CERT_PEM="$(cat /some/ca.pem)" \
  -e CA_KEY_PEM="$(cat /some/ca.key)" \
  -p 3000:3000 -p 9341:9341 \
  opencode-daytona-proxy:latest

# In another terminal:
curl -fsS http://127.0.0.1:9341/health   # {"ok":true,"uptime_secs":N}

# Push initial config (same contract ProxyManager.pushConfig uses):
curl -fsS -X PUT http://127.0.0.1:9341/admin/config \
  -H 'Authorization: Bearer test' \
  -H 'Content-Type: application/json' \
  -d '{"keys":{"anthropic":"sk-ant-x"},"secrets":[]}'
```

## Push + register as a Daytona snapshot

```bash
docker tag opencode-daytona-proxy:latest <registry>/<org>/opencode-daytona-proxy:latest
docker push <registry>/<org>/opencode-daytona-proxy:latest
```

Then in the Daytona UI (Snapshots → Create) or CLI, register the pushed
image as a snapshot and reference it from `opencode.jsonc`:

```jsonc
"daytona": {
  "proxy": {
    "sandboxName": "opencode-proxy-shared",
    "snapshot": "opencode-daytona-proxy"
  }
}
```

## Rebuild after proxy changes

Any change to `rust-proxy/**` needs a rebuild: `npm run build:proxy` then
`docker build` again, push, and delete the running proxy sandbox (default
name `opencode-proxy-shared`) so `ProxyManager.ensureRunning()` picks up
the new snapshot on the next workspace create.
