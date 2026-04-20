# Testing `opencode-daytona` with a real OpenCode client

This guide walks the full loop: build the plugin locally, point an
OpenCode install at it, and create a Daytona-backed workspace. Follow it
top-to-bottom the first time; for re-runs only steps 7 and 8 are needed.

> **Heads-up on config shape.** The `README.md` example shows a top-level
> `daytona` key for readability. The form OpenCode actually passes to
> plugins is the **plugin-tuple** syntax below — both shapes are
> accepted by `loadConfig`, but the tuple form is the one the plugin
> system guarantees.

---

## 1. Install OpenCode (if not already)

```bash
npm i -g opencode-ai
opencode --version
```

Experimental workspaces land in `1.4.11`; `1.14.x` and later are known
to work.

## 2. Build the plugin

The build has two parts — a Rust proxy binary and the TypeScript plugin.
One-time toolchain prereqs on macOS:

```bash
brew tap messense/macos-cross-toolchains
brew install \
  messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
  messense/macos-cross-toolchains/aarch64-unknown-linux-musl
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
```

Then:

```bash
cd /Users/vedran/Projects/opencode-daytona
npm install
npm run build:all       # builds both Rust binaries + dist/
# or separately:
#   npm run build:proxy  → bin/opencode-daytona-proxy-linux-{amd64,arm64}
#   npm run build        → dist/
```

## 3. Make the plugin importable from OpenCode

Pick one.

### Option A — `npm link` (reusable across projects)

```bash
cd /Users/vedran/Projects/opencode-daytona
npm link

cd /path/to/your/test-project
npm link opencode-daytona
```

Your `opencode.jsonc` can then reference the plugin by name:

```jsonc
"plugin": [["opencode-daytona", { /* opts */ }]]
```

### Option B — absolute path (no linking)

Reference the built entry file directly:

```jsonc
"plugin": [
  ["/Users/vedran/Projects/opencode-daytona/dist/index.js", { /* opts */ }]
]
```

## 4. Prepare Daytona snapshots

Two snapshots are used:

| Snapshot             | Used for                 | How to build                                                                                                                                                                                   |
|----------------------|--------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `workspace.snapshot` | Per-workspace sandbox    | Use [`images/workspace/Dockerfile`](images/workspace/Dockerfile) (full devcontainer with Python/Go/Node/Rust/Java + pinned `opencode-ai` + pre-baked proxy binary). Any Linux image also works — the plugin will upload the binary and `npm i -g opencode-ai@latest` lazily. |
| `proxy.snapshot`     | Shared proxy sandbox     | Build and push the image in [`images/proxy/Dockerfile`](images/proxy/Dockerfile). See [images/proxy/README.md](images/proxy/README.md).                                                        |

Quickstart for the proxy snapshot (after `npm run build:proxy`):

```bash
cd /Users/vedran/Projects/opencode-daytona
docker build -f images/proxy/Dockerfile -t <registry>/<org>/opencode-daytona-proxy:latest .
docker push <registry>/<org>/opencode-daytona-proxy:latest
# then register the pushed tag as a snapshot in the Daytona UI/CLI
```

## 5. Configure `.opencode/opencode.jsonc` in the test project

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "experimental": { "workspaces": true },
  "plugin": [
    ["opencode-daytona", {
      "daytona": {
        "api": {
          "key": "{env:DAYTONA_API_KEY}",
          "url": "https://app.daytona.io/api"
        },
        "workspace": {
          "snapshot": "node-22:latest",
          "root": "/home/daytona/workspace"
        },
        "proxy": {
          "sandboxName": "opencode-proxy-shared",
          "snapshot": "opencode-daytona-proxy:latest",
          "autoStopMinutes": 60
        },
        "providers": {
          "anthropic": { "apiKey": "{env:ANTHROPIC_API_KEY}" }
        },
        "secrets": [],
        "git": {
          "githubToken": "{env:GITHUB_TOKEN}"
        },
        "sync": {
          "extraIgnore": [],
          "forceSync": []
        }
      }
    }]
  ]
}
```

`{env:VAR}` values are resolved from the shell environment at plugin
load time. Real provider keys never leave this process — the workspace
sandbox only gets the adminToken as a placeholder "API key" plus a
proxy base URL; the MITM + LLM proxy sandbox does the real swap.

## 6. Export env vars

```bash
export DAYTONA_API_KEY=dtn-...
export ANTHROPIC_API_KEY=sk-ant-...

# Optional: enables cloning/pushing private GitHub repos and `gh` from
# inside the sandbox. Set either here or via daytona.git.githubToken in
# opencode.jsonc. The real value never reaches the sandbox.
export GITHUB_TOKEN=ghp_...
```

## 7. Run OpenCode in serve + attach mode

Running the server and client in separate terminals is the fastest way
to see plugin logs.

```bash
# Terminal A — plugin logs go here
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode serve
```

```bash
# Terminal B — TUI
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode attach http://localhost:4096
```

## 8. Create a workspace

In terminal B's TUI:

1. Open the session list.
2. Press **Ctrl+W**.
3. Pick **Daytona** from the list.

Watch terminal A for the expected sequence:

```
proxy: ensureRunning    → create sandbox       (first run only)
proxy: signed URLs      → llm-proxy + /tunnel (wss://)
proxy: admin push       → curl PUT /admin/config (real keys + secrets)
provision workspace sandbox
workspace: bootstrap    → mkdir + CA cert upload
workspace: start proxy  → tunnel-client :9339 with SECRET_DOMAINS
worktree                → git worktree add + overlay dirty
seedCode                → rsync worktree into sandbox
pull driver             → attached (on-demand or continuous)
initWorkspace           → .git/opencode, supervisor start
target manager          → loopback forwarder bound to 127.0.0.1:<port>
health poll             → /app → 200
```

Subsequent workspaces reuse the shared proxy sandbox and are faster.

## 9. Verify it's actually remote

Once the session opens in the new workspace, try:

```
run `hostname && pwd && env | grep -E '^(ANTHROPIC|OPENCODE|HTTPS_PROXY)' | sort`
```

Expected output:

- A Daytona-style hostname (not your laptop)
- `/home/daytona/workspace` as cwd
- `ANTHROPIC_BASE_URL=<proxy URL>/llm-proxy/anthropic/v1`
- `ANTHROPIC_API_KEY=oc-proxy-…` (the PROXY_AUTH_TOKEN — the real key
  never leaves the shared proxy sandbox)
- `HTTPS_PROXY=http://127.0.0.1:9339` (the in-workspace Rust proxy)
- `OPENCODE_WORKSPACE_ID=<uuid>`
- `OPENCODE_EXPERIMENTAL_WORKSPACES=true`

Also verify the local proxy's health inside the sandbox:

```
run `curl -fsS http://127.0.0.1:9339/health`
```

## 10. Troubleshooting

| Symptom                                                         | Likely cause                                                                           | Fix                                                                                                                         |
|-----------------------------------------------------------------|----------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------|
| `Failed to resolve plugin` in serve logs                        | Plugin not linked / path typo                                                          | `npm link` again, or switch to absolute-path form                                                                           |
| Plugin starts but `Ctrl+W` doesn't show "Daytona"               | `experimental.workspaces` false **or** env flag missing                                | Both the jsonc flag **and** `OPENCODE_EXPERIMENTAL_WORKSPACES=true` are required                                            |
| `opencode-daytona: invalid config` thrown during create         | Config validation failed                                                               | Serve log prints the exact path; usually `daytona.api.key` missing or `{env:...}` unresolved                                |
| `create()` hangs at "polling health"                            | Snapshot lacks `opencode`; fallback `npm i -g` running                                 | Wait ~60 s for first install, or bake `opencode` into the snapshot                                                          |
| `proxy admin push failed (exit 7)`                              | Shared proxy sandbox's `/admin/config` port unreachable inside the sandbox             | Usually a snapshot w/o curl installed or firewalled loopback. Check `images/proxy/Dockerfile` matches your snapshot base.   |
| `tunnel-client did not become healthy at http://127.0.0.1:9339` | Rust binary failed to start in the workspace                                           | Check `~/.opencode-daytona/proxy.log` inside the sandbox; likely arch mismatch between binary and snapshot.                 |
| Proxy sandbox keeps getting recreated                           | Daytona auto-deleted after idle timeout                                                | Raise `proxy.autoStopMinutes`, or pre-start the sandbox in Daytona UI                                                       |
| Config changed but workspace still sees old keys                | Existing shared proxy sandbox has the old values cached                                | `PUT /admin/config` is atomic; next `ensureRunning` re-pushes. Or delete the proxy sandbox and let it get recreated.        |
| `EADDRINUSE` on loopback forwarder                              | Leftover forwarder from a crashed run                                                  | Kill any orphan `node` processes, or reload OpenCode                                                                        |

## 11. Tear down cleanly

Exit OpenCode, then in the Daytona UI / CLI delete:

- Every sandbox with label `managed-by=opencode-daytona`
  (`role=workspace` and `role=proxy`)

And on the host:

```bash
rm -rf ~/.cache/opencode-daytona   # CA cert + per-sandbox ssh configs
```

---

## Appendix: pure-plugin smoke test (no Daytona)

If you only want to confirm the plugin **registers** without touching
Daytona, the in-repo test suite already covers that path:

```bash
cd /Users/vedran/Projects/opencode-daytona
npm test                  # 54 TS unit + integration tests, ~2 s
npm run test:rust         # 25 Rust unit + integration tests
```

The TS suite runs everything against the in-memory `FakeSandboxProvider`
plus real local HTTP and WebSocket servers, including the target
forwarder's retry-on-4xx behaviour and the full adaptor lifecycle. The
Rust suite exercises the admin endpoint (PUT/GET/auth), CONNECT bypass
for non-secret domains, and host-pattern matching (exact + `*.suffix`).

## Appendix: gated real-Daytona e2e

A single end-to-end test exercises the live adaptor against your Daytona
account. It is skipped unless both env vars are set:

```bash
DAYTONA_API_KEY_E2E=<key> \
OPENCODE_DAYTONA_SNAPSHOT=<workspace snapshot> \
OPENCODE_DAYTONA_PROXY_SNAPSHOT=<proxy snapshot, optional — defaults to workspace snapshot> \
  npm run test:e2e
```

Expect it to take 2–4 minutes on cold start (proxy + workspace
provisioning) and 30–60 seconds on warm runs.
