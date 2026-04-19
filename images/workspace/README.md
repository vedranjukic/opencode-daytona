# Workspace snapshot image

Full-fat multi-language devcontainer suitable for use as
`daytona.workspace.snapshot` in `opencode.jsonc`. Ships with everything a
typical coding agent might want — Python, Node, Go, Rust, Java, LSPs,
`ripgrep`, `fd`, `gh` CLI, `ffmpeg`, an optional VNC desktop — **and** the
two runtime pieces the plugin cares about:

1. **Up-to-date `opencode-ai`** (pinned via `OPENCODE_VERSION` build arg)
   so the in-sandbox `opencode serve` matches the host's
   `experimental_workspace` API.
2. **Pre-baked Rust proxy binary** at `/usr/local/bin/opencode-daytona-proxy`
   so the plugin's `resolveProxyBinary` hits the fast path and never has
   to upload the ~6 MB binary per workspace.

Derived from
[codeany/images/default/Dockerfile](../../../codeany/images/default/Dockerfile)
with vendor-specific plugins (`oh-my-openagent`, `openclaw`,
`@anthropic-ai/claude-code`) removed and opencode-ai bumped from `1.3.14`
to the current release.

## Prereqs

1. Build the Rust proxy binaries first — the Dockerfile `COPY`s them out
   of `./bin/`:

   ```bash
   # macOS cross-compile prereqs (one-time):
   brew tap messense/macos-cross-toolchains
   brew install \
     messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
     messense/macos-cross-toolchains/aarch64-unknown-linux-musl
   rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl

   npm run build:proxy    # emits bin/opencode-daytona-proxy-linux-{amd64,arm64}
   ```

2. Docker. If you want both architectures in one manifest, use buildx.

## Build

From the **repo root** (build context must be the repo, so the `COPY
bin/opencode-daytona-proxy-linux-${TARGETARCH}` resolves):

```bash
cd /Users/vedran/Projects/opencode-daytona

# Single-arch, matches your host:
docker build -f images/workspace/Dockerfile \
  -t <registry>/<org>/opencode-daytona-workspace:0.1.0 .

# Multi-arch manifest, push to a registry Daytona can pull from:
docker buildx build -f images/workspace/Dockerfile \
  --platform linux/amd64,linux/arm64 \
  -t <registry>/<org>/opencode-daytona-workspace:0.1.0 --push .
```

Build time is ~15-20 min on a cold cache (big Python ML deps dominate).

## Register as a Daytona snapshot

```bash
# Daytona UI path: Snapshots → Create, paste the pushed image tag.
# Or via CLI (syntax varies by daytona-cli version):
daytona snapshot create opencode-daytona-workspace \
  --image <registry>/<org>/opencode-daytona-workspace:0.1.0
```

Then point the plugin at it:

```jsonc
"daytona": {
  "workspace": {
    "snapshot": "opencode-daytona-workspace:0.1.0"
  }
}
```

## Keeping opencode versions aligned

The host's `opencode-ai` version is pinned in your
`~/.config/opencode/opencode.json` (or shell `$PATH`). The sandbox
version is pinned by the `OPENCODE_VERSION` build arg:

```bash
docker build -f images/workspace/Dockerfile \
  --build-arg OPENCODE_VERSION=1.14.18 \
  -t <registry>/<org>/opencode-daytona-workspace:1.14.18 .
```

Bump both in lockstep when opencode releases a new experimental workspace
API. Mismatch symptoms include `404` on session-create and
`Failed to parse JSON` from workspace-sync.

## What got removed from codeany's image

Straight deletions (not used by opencode-daytona):

- `oh-my-openagent` npm package + its opencode config writeback
- `openclaw` + `@anthropic-ai/claude-code` (competing agent bins)
- The `/home/daytona/bridge` pre-install (codeany-specific orchestrator)
- The codeany-specific prewarm command at `/home/daytona/.opencode/bin/opencode`

## What got added

- `fd-find`, `jq`, `rsync`, `openssh-client` (first three nice-to-haves,
  the last two accelerate code seeding).
- `/usr/local/bin/opencode-daytona-proxy` — the Rust binary.

## Troubleshooting

| Symptom                                                    | Cause                                                                                                       |
|------------------------------------------------------------|-------------------------------------------------------------------------------------------------------------|
| Build fails at `COPY bin/opencode-daytona-proxy-linux-*`   | Ran `docker build` before `npm run build:proxy`. Produce the binaries first, then rebuild.                  |
| Workspace boots but `opencode` not on PATH                 | nvm default didn't persist for the user shell. Add `source /usr/local/share/nvm/nvm.sh` to the supervisor.  |
| Plugin still uploads the binary despite pre-bake           | Verify the snapshot actually contains it: `daytona sandbox exec <id> -- ls -l /usr/local/bin/opencode-daytona-proxy`. |
