# Docker images

This directory holds the two Docker images opencode-daytona cares about.
Both are built locally, pushed to a registry, and registered as Daytona
snapshots referenced from `opencode.jsonc`.

| Image                                                 | Role                                                                 | Required?                                                 |
|-------------------------------------------------------|----------------------------------------------------------------------|-----------------------------------------------------------|
| [`images/proxy/Dockerfile`](proxy/Dockerfile)         | Shared proxy sandbox — runs the Rust MITM/LLM/tunnel binary          | **Yes** (one shared sandbox backs every workspace)        |
| [`images/workspace/Dockerfile`](workspace/Dockerfile) | Full-fat workspace base (Python/Go/Node/Rust/Java LSPs + opencode + pre-baked proxy binary) | **No** — the plugin can upload the binary and install opencode lazily, but the snapshot saves ~60s on first boot |

See each subfolder's README for build and registration details:

- [`images/proxy/README.md`](proxy/README.md)
- [`images/workspace/README.md`](workspace/README.md)

## Shared prereq — build the Rust binaries first

Both images `COPY` prebuilt Linux musl binaries out of `../bin/`. Produce
them once before either Docker build:

```bash
# macOS prereqs (one-time):
brew tap messense/macos-cross-toolchains
brew install \
  messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
  messense/macos-cross-toolchains/aarch64-unknown-linux-musl
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl

# From the repo root:
npm run build:proxy
ls bin/opencode-daytona-proxy-linux-*   # amd64 + arm64, ~6 MB each
```

The binaries are statically linked against musl so either image base
needs no libc. They also run directly on any Linux sandbox via
`sandbox.fs.uploadFile` (see `src/runtime/proxy-bootstrap.ts`).
