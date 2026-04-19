# opencode-daytona

An [OpenCode](https://opencode.ai) `experimental_workspace` plugin that runs
your OpenCode sessions in a [Daytona](https://www.daytona.io) sandbox.

When you create a workspace in OpenCode, this plugin:

1. Provisions a Daytona sandbox from your configured snapshot.
2. Seeds the sandbox with your current working directory. If the cwd has a
   git origin, it clones inside the sandbox and overlays your local
   modifications; otherwise it rsyncs the whole tree (respecting
   language-aware ignore rules, overridable via `forceSync`).
3. Starts `opencode serve` inside the sandbox under a bash restart loop so
   crashes recover automatically.
4. Exposes the sandbox to your local OpenCode client as a stable
   `http://127.0.0.1:<port>` URL via a local loopback forwarder, so signed
   URL expiry is invisible to OpenCode.

All LLM provider keys and user-defined secrets route through a **separate,
shared, lazy-provisioned "proxy" sandbox** — real keys never land on the
workspace sandbox.

## Install

```
npm install --save-dev opencode-daytona
```

This plugin requires `@opencode-ai/plugin` (peer dependency) and Node ≥ 20.

## Configure

Edit `.opencode/opencode.jsonc` (or wherever your OpenCode config lives):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-daytona"],
  "experimental": { "workspaces": true },
  "daytona": {
    "api": {
      "key": "{env:DAYTONA_API_KEY}",
      "url": "https://app.daytona.io/api"
    },
    "workspace": { "snapshot": "opencode-default:latest" },
    "proxy": {
      "sandboxName": "opencode-proxy-shared",
      "snapshot": "opencode-proxy:latest",
      "autoStopMinutes": 60
    },
    "providers": {
      "anthropic": { "apiKey": "{env:ANTHROPIC_API_KEY}" },
      "openai": { "apiKey": "{env:OPENAI_API_KEY}" }
    },
    "secrets": [
      {
        "name": "STRIPE_KEY",
        "domain": "api.stripe.com",
        "authType": "bearer",
        "value": "{env:STRIPE_KEY}"
      }
    ],
    "sync": {
      "extraIgnore": ["coverage/", ".cache/"],
      "forceSync": ["node_modules/some-patched-pkg/"]
    }
  }
}
```

`{env:VAR}` strings are resolved at load time from `process.env`. Any key
you configure here lives **only** on the proxy sandbox; the workspace
sandbox always receives placeholder values plus the proxy's base URL.

### Configuration reference

| Key | Required | Description |
|---|---|---|
| `api.key` | yes | Daytona API key. |
| `api.url` | no | Daytona API base. Default `https://app.daytona.io/api`. |
| `workspace.snapshot` | no | Snapshot used to create each workspace sandbox. |
| `proxy.sandboxName` | no | Shared proxy-sandbox name. Default `opencode-proxy-shared`. |
| `proxy.snapshot` | no | Snapshot used for the proxy sandbox. |
| `proxy.autoStopMinutes` | no | Proxy sandbox auto-stop after idle minutes. |
| `providers.<name>.apiKey` | no | Real provider key. Never leaves the host/proxy. |
| `secrets[]` | no | User-defined secrets injected into outbound HTTPS by the MITM proxy. |
| `sync.extraIgnore` | no | Additional ignore patterns appended to the built-in list. |
| `sync.forceSync` | no | Negated patterns — always ship these even if other rules would ignore them. |

#### Built-in ignores

Applied before `extraIgnore` and `forceSync`:

```
.git/  node_modules/  dist/  build/  out/  .next/  .turbo/  .cache/
.DS_Store
.venv/  venv/  __pycache__/  *.pyc  .pytest_cache/  .mypy_cache/
target/  bin/  vendor/  .gradle/
*.log  coverage/  .env  .env.*
```

`.env.example` is always kept.

## Use

Enable the experimental workspace flag:

```
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode
```

Then in OpenCode's session list press `Ctrl+W` and pick **Daytona**.

## Debugging

Run the OpenCode server in one terminal and attach in another:

```
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode serve
# in another terminal
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode attach http://localhost:4096
```

Plugin logs go to the `serve` terminal.

## Architecture

```
local opencode client
        │
        ▼
target URL  http://127.0.0.1:PORT (stable, per workspace)
        │
        ▼
local loopback forwarder  ── refreshes Daytona signed URL on schedule + 4xx
        │
        ▼
Daytona workspace sandbox  (opencode serve under bash restart loop)
        │
        ├── all LLM calls  → proxy sandbox :3000 (real keys injected here)
        └── HTTPS_PROXY    → proxy sandbox :9350 (MITM with CA the sandbox trusts)
```

- The **loopback forwarder** hides signed-URL expiry from OpenCode's
  cached sync-loop target. Refreshes proactively `5 min` before TTL and
  reactively on upstream `401`/`403`.
- The **proxy sandbox** is lazily provisioned on the first workspace and
  reused across all subsequent ones.
- Code seeding uses `rsync` over `ssh` when available (delta transfers +
  connection multiplexing via `ControlMaster`), falling back to `tar | ssh`
  or finally to the Daytona fs SDK.

## Testing

```
npm test           # unit + integration (in-memory fake provider)

# Real Daytona round-trip — needs both env vars set:
DAYTONA_API_KEY_E2E=<key> \
OPENCODE_DAYTONA_SNAPSHOT=<workspace snapshot> \
OPENCODE_DAYTONA_PROXY_SNAPSHOT=<proxy snapshot, optional> \
  npm run test:e2e
```

## Limitations (v1)

- Only the Daytona provider is supported. Docker / Apple Container / Local
  are deferred.
- Workspace forking (`from` argument) is not yet supported by OpenCode.
- `.git/opencode` is written manually; OpenCode will automate this
  upstream in a future release.
- Key rotation: changing `daytona.providers.*` or `daytona.secrets` after
  the shared proxy sandbox has been provisioned requires deleting the
  proxy sandbox (named by `daytona.proxy.sandboxName`) so it gets
  re-created with the new config. A live-refresh admin endpoint exists on
  the proxy server but is not yet used from the control plane.

## License

MIT — see [LICENSE](LICENSE).
