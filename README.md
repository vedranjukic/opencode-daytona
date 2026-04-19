# opencode-daytona

An [OpenCode](https://opencode.ai) `experimental_workspace` plugin that runs
your OpenCode sessions in a [Daytona](https://www.daytona.io) sandbox.

When you create a workspace in OpenCode, this plugin:

1. Provisions a Daytona sandbox from your configured snapshot.
2. Seeds the sandbox with your current working directory. If the cwd has a
   git origin, it clones inside the sandbox and overlays your local
   modifications; otherwise it rsyncs the whole tree (respecting
   language-aware ignore rules, overridable via `forceSync`).
3. Starts an in-workspace Rust proxy binary that filters outbound HTTPS
   traffic: secret-domain requests tunnel through the shared proxy for
   credential injection; everything else bypasses direct to the internet.
4. Starts `opencode serve` inside the sandbox under a bash restart loop so
   crashes recover automatically.
5. Exposes the sandbox to your local OpenCode client as a stable
   `http://127.0.0.1:<port>` URL via a local loopback forwarder, so signed
   URL expiry is invisible to OpenCode.

Real LLM provider keys and user-defined secret values live only on the
**shared proxy sandbox** (provisioned lazily on the first workspace and
reused across all subsequent ones). The workspace sandbox never sees
them — only placeholders.

## Install

```
npm install --save-dev opencode-daytona
```

This plugin requires `@opencode-ai/plugin` (peer dependency) and Node ≥ 20.
Prebuilt Linux musl binaries for the in-workspace proxy ship inside the
package (`bin/opencode-daytona-proxy-linux-{amd64,arm64}`) — nothing to
build at install time.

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
    "workspace": {
      "snapshot": "opencode-default:latest",
      "root": "/home/daytona/workspace"
    },
    "proxy": {
      "sandboxName": "opencode-proxy-shared",
      "snapshot": "opencode-daytona-proxy:latest",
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
    "git": {
      "githubToken": "{env:GITHUB_TOKEN}"
    },
    "sync": {
      "extraIgnore": ["coverage/", ".cache/"],
      "forceSync": ["node_modules/some-patched-pkg/"]
    }
  }
}
```

`{env:VAR}` strings are resolved at load time from `process.env`. Any key
you configure here lives **only** on the shared proxy sandbox; the
workspace sandbox always receives placeholder values plus the proxy's
base URL.

### Configuration reference

| Key                       | Required | Description                                                                                        |
|---------------------------|----------|----------------------------------------------------------------------------------------------------|
| `api.key`                 | yes      | Daytona API key.                                                                                   |
| `api.url`                 | no       | Daytona API base. Default `https://app.daytona.io/api`.                                            |
| `workspace.snapshot`      | no       | Snapshot used to create each workspace sandbox.                                                    |
| `workspace.root`          | no       | Absolute path inside the sandbox where the code is seeded. Default `/home/daytona/workspace`.      |
| `proxy.sandboxName`       | no       | Shared proxy-sandbox name. Default `opencode-proxy-shared`.                                        |
| `proxy.snapshot`          | no       | Snapshot used for the proxy sandbox.                                                               |
| `proxy.autoStopMinutes`   | no       | Proxy sandbox auto-stop after idle minutes.                                                        |
| `providers.<name>.apiKey` | no       | Real provider key. Never leaves the host/proxy.                                                    |
| `secrets[]`               | no       | User-defined secrets injected into outbound HTTPS by the MITM proxy.                               |
| `git.githubToken`         | no       | GitHub PAT used to clone/push private repos and call `api.github.com`. Falls back to `process.env.GITHUB_TOKEN`. Never reaches the sandbox — the MITM injects it on the wire. |
| `sync.extraIgnore`        | no       | Additional ignore patterns appended to the built-in list.                                          |
| `sync.forceSync`          | no       | Negated patterns — always ship these even if other rules would ignore them.                        |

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

### Private GitHub repositories

To clone/push private repos and call `api.github.com` from inside the
sandbox (including via `gh`), provide a personal access token one of
two ways:

- **Environment (simplest)**: export `GITHUB_TOKEN` on the host running
  `opencode`. The plugin picks it up automatically if
  `daytona.git.githubToken` is unset.
- **Config**: set `daytona.git.githubToken` (usually as `"{env:GITHUB_TOKEN}"`)
  in `opencode.jsonc`.

When a token is configured, the plugin synthesizes two `basic`-auth
secrets for `github.com` and `api.github.com` with value
`x-access-token:<PAT>` — the canonical form GitHub accepts for
PAT-over-HTTPS. The real token stays on the shared proxy; the workspace
sandbox only sees a `GITHUB_TOKEN` placeholder. Any `Authorization`
header the workspace sends to those domains is stripped and replaced by
the MITM, so `git clone`, `git push`/`pull`, and `gh` all work without
the PAT ever living on disk in the sandbox.

Fine-grained PATs and GitHub App installation tokens work the same way
since they're also accepted as `x-access-token:<token>` over HTTPS
basic. If you declare your own `secrets[]` entry for `github.com` or
`api.github.com`, your entry wins — the synthesizer skips domains you
have claimed.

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

```mermaid
flowchart TD
  oc[local opencode client]
  fwd["loopback forwarder<br/>http://127.0.0.1:PORT"]
  ws["Daytona workspace sandbox"]
  rust["in-workspace proxy<br/>(opencode-daytona-proxy)<br/>:9339 — filters by SECRET_DOMAINS"]
  serve["opencode serve :4098"]
  shared["Shared proxy sandbox<br/>(opencode-daytona-proxy)"]
  sharedMitm[":9340 MITM +<br/>secret injection"]
  sharedLlm[":3000 LLM proxy +<br/>/tunnel WS bridge"]
  sharedAdmin[":9341 admin<br/>(127.0.0.1 only)"]
  internet[Upstream hosts]

  oc --> fwd --> ws
  ws --> serve
  ws -->|"HTTPS_PROXY"| rust
  rust -->|"match secret domain<br/>WebSocket tunnel"| sharedLlm
  rust -->|"no match<br/>direct TCP"| internet
  sharedLlm --> sharedMitm
  sharedMitm -->|"inject real secret"| internet
  sharedLlm -->|"inject real API key"| internet
  serve -->|"ANTHROPIC_BASE_URL"| sharedLlm
  shared --> sharedMitm
  shared --> sharedLlm
  shared --> sharedAdmin
```

Key points:

- **In-workspace Rust proxy** runs on `127.0.0.1:9339` and is set as
  `HTTPS_PROXY` for the workspace. For CONNECTs it checks the target host
  against the baked `SECRET_DOMAINS` list (derived from `daytona.secrets[].domain`).
  Matches get tunneled over WebSocket to the shared proxy's `/tunnel`
  endpoint where the shared MITM decrypts and injects the real credential.
  Misses (npm, crates.io, `docker pull`, etc.) get a plain TCP passthrough.
- **Shared proxy sandbox** runs the same `opencode-daytona-proxy` binary in
  proxy-server mode. Real keys are pushed post-start via a private
  `PUT /admin/config` call (loopback-only :9341) so Daytona's audit log of
  sandbox creation never records them. The mutable config lives behind
  `arc-swap` — updates are zero-downtime.
- **Loopback forwarder** hides signed-URL expiry from OpenCode's cached
  sync-loop target. Refreshes proactively 5 min before TTL and reactively
  on upstream `401` / `403`.
- **Code seeding** uses `rsync` over `ssh` when available (delta transfers +
  connection multiplexing via `ControlMaster`), falling back to `tar | ssh`
  or finally to the Daytona fs SDK.

### Admin HTTP API

Internal-only, on `127.0.0.1:9341` of the shared proxy sandbox. Bearer
auth via `PROXY_AUTH_TOKEN` (random per `ProxyManager` instance).

| Method + Path         | Auth                      | Description                                                               |
|-----------------------|---------------------------|---------------------------------------------------------------------------|
| `GET  /health`        | none                      | Liveness: `{"ok":true,"uptime_secs":N}`                                   |
| `PUT  /admin/config`  | `Bearer`                  | Atomic replace. Body: `{"keys":{"anthropic"?,"openai"?},"secrets":[…]}`.  |
| `GET  /admin/config`  | `Bearer`                  | Introspect. Values redacted (`keys` → bool, `secrets[]` without `value`). |

`PUT` semantics: omitted top-level fields (`keys` or `secrets`) are
preserved; each provided sub-field is wholesale replaced. Sending
`{"secrets": []}` wipes the secret list.

`validate_secret` on the server rejects unknown `authType` values
(400 `{"error":"…"}`). Accepted: `bearer | x-api-key | basic | header:<name>`.

## Testing

```
npm test           # 56 unit + integration tests (in-memory fake provider)
npm run test:rust  # 25 Rust unit + integration tests

# Real Daytona round-trip — needs both env vars set:
DAYTONA_API_KEY_E2E=<key> \
OPENCODE_DAYTONA_SNAPSHOT=<workspace snapshot> \
OPENCODE_DAYTONA_PROXY_SNAPSHOT=<proxy snapshot, optional> \
  npm run test:e2e
```

## Build

The Rust proxy binary is compiled to both linux-amd64 and linux-arm64
statically-linked musl binaries. macOS prereqs:

```bash
brew tap messense/macos-cross-toolchains
brew install \
  messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
  messense/macos-cross-toolchains/aarch64-unknown-linux-musl
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
```

Then:

```bash
npm run build:proxy   # emits bin/opencode-daytona-proxy-linux-{amd64,arm64}
npm run build         # emits dist/ (TypeScript)
npm run build:all     # both in sequence
```

## Limitations (v1)

- `.git/opencode` is written manually; OpenCode will automate this
  upstream in a future release.

## License

MIT — see [LICENSE](LICENSE).
