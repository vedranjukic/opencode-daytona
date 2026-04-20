# opencode-daytona

An [OpenCode](https://opencode.ai) `experimental_workspace` plugin that runs
your OpenCode sessions in a [Daytona](https://www.daytona.io) sandbox.

When you create a workspace in OpenCode, this plugin:

1. On git repos, creates a local **git worktree**
   (`opencode/<slug>` branch under
   `~/.local/share/opencode/worktree/<projectID>/<slug>` — the same
   layout opencode's stock folder-worktree workspace uses) and overlays
   your uncommitted changes into it. This worktree becomes the merge
   staging area on the host: the sandbox never writes directly to your
   main checkout.
2. Provisions a Daytona sandbox from your configured snapshot.
3. Bootstraps a real `.git` inside the sandbox so the agent can use
   `git status`, `git log`, `git diff`, `git commit`. Default
   (`worktree.seedGit: "auto"`) probes whether origin has your current
   commit: if yes, `sandbox.git.clone(origin, ...)`; otherwise ships a
   shallow `git bundle` from the worktree and unbundles it in the
   sandbox. Both end on branch `opencode/<slug>` with `origin` wired
   up so `git push` still flows through the MITM.
4. Seeds the sandbox with the **worktree directory** (HEAD + dirty
   overlay in a single consistent tree) via `rsync` over `ssh`, falling
   back to `tar | ssh` or the Daytona SDK upload path if local `ssh`
   isn't available. Ignore rules (built-in + `extraIgnore` +
   `forceSync`) still apply. For non-git cwds, the raw cwd is shipped
   instead and both the worktree and git-setup steps are skipped.
5. Starts an in-workspace Rust proxy binary that filters outbound HTTPS
   traffic: secret-domain requests tunnel through the shared proxy for
   credential injection; everything else bypasses direct to the internet.
6. Starts `opencode serve` inside the sandbox under a bash restart loop so
   crashes recover automatically.
7. Attaches a **pull driver** that carries sandbox-side working-tree
   changes back into the local worktree. Two modes (configurable):
   - `continuous` *(default)* — polls every `syncIntervalMs` (default
     5s) for the lifetime of the workspace. Dirty-latch coalesces
     overlapping ticks so a slow rsync never stacks up. This is the
     only mode that actually syncs during a live session; opencode's
     workspace adaptor interface has no lifecycle hooks between
     `create()` and `remove()`, so there's no external trigger.
   - `on-demand` — no timer. Pulls run only on workspace teardown
     (`autoPullOnRemove`) and when something invokes the adaptor's
     exported `pullFromSandbox(info)` entrypoint. Useful for headless
     / batch-style flows where you drive the sync from an external
     script; otherwise it's effectively "teardown-only".
8. Exposes the sandbox to your local OpenCode client as a stable
   `http://127.0.0.1:<port>` URL via a local loopback forwarder, so signed
   URL expiry is invisible to OpenCode.

After you're done in a session, `cd` into the worktree and drive the
merge back into your main branch with plain git:

```
cd ~/.local/share/opencode/worktree/<projectID>/<slug>
git diff main
git checkout main && git merge --no-ff opencode/<slug>
```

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
      "root": "/home/daytona/workspace",
      "autoStopMinutes": 60,
      "autoArchiveMinutes": 0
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
    },
    "worktree": {
      "syncMode": "continuous",
      "syncIntervalMs": 5000,
      "seedGit": "auto",
      "autoPullOnRemove": true,
      "removeOnWorkspaceRemove": false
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
| `workspace.autoStopMinutes` | no     | Auto-stop the workspace sandbox after N minutes idle. Default `60`. Set `0` to disable (sandbox runs until you `remove()` the workspace). The host's `TargetManager` auto-starts the sandbox on the next `target()` call, so a stopped sandbox is transparently revived. |
| `workspace.autoArchiveMinutes` | no  | Auto-archive the workspace sandbox after N minutes. Default `0` — which Daytona interprets as "the maximum interval allowed on your plan" (typically 7 days), i.e. as close to "disabled" as the SDK permits. Archived sandboxes can't be ssh'd into without manual unarchive. |
| `proxy.sandboxName`       | no       | Shared proxy-sandbox name. Default `opencode-proxy-shared`.                                        |
| `proxy.snapshot`          | no       | Snapshot used for the proxy sandbox.                                                               |
| `proxy.autoStopMinutes`   | no       | Proxy sandbox auto-stop after idle minutes.                                                        |
| `providers.<name>.apiKey` | no       | Real provider key. Never leaves the host/proxy.                                                    |
| `secrets[]`               | no       | User-defined secrets injected into outbound HTTPS by the MITM proxy.                               |
| `git.githubToken`         | no       | GitHub PAT used to clone/push private repos and call `api.github.com`. Falls back to `process.env.GITHUB_TOKEN`. Never reaches the sandbox — the MITM injects it on the wire. |
| `sync.extraIgnore`        | no       | Additional ignore patterns appended to the built-in list.                                          |
| `sync.forceSync`          | no       | Negated patterns — always ship these even if other rules would ignore them.                        |
| `worktree.root`           | no       | Base directory for local worktrees. Defaults to `~/.local/share/opencode/worktree` on ALL platforms (matching opencode's own `Global.Path.data` — it uses XDG-style paths on macOS too, not `~/Library/Application Support`). Overridable via `OPENCODE_DATA_DIR` or `XDG_DATA_HOME`. |
| `worktree.syncMode`       | no       | `"on-demand"` *(default)* or `"continuous"`. Picks whether sandbox→worktree sync runs on a timer or only on explicit calls. |
| `worktree.syncIntervalMs` | no       | Poll interval in continuous mode. Default `5000`, clamped to ≥ `1000`.                             |
| `worktree.seedGit`        | no       | How the sandbox gets its `.git` at seed time: `"auto"` *(default)*, `"clone"`, `"bundle"`, `"none"`. See "Sandbox git setup" below. |
| `worktree.autoPullOnRemove` | no     | Run one final reverse-sync right before the sandbox is deleted. Default `true`.                    |
| `worktree.removeOnWorkspaceRemove` | no | Tear down the local worktree + branch when the workspace is removed. Default `false` (keep it for `git merge`). |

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
  cwdDir["host cwd<br/>(user's checkout)"]
  wt["local git worktree<br/>opencode/&lt;slug&gt;"]
  fwd["loopback forwarder<br/>http://127.0.0.1:PORT"]
  ws["Daytona workspace sandbox"]
  rust["in-workspace proxy<br/>(opencode-daytona-proxy)<br/>:9339 — filters by SECRET_DOMAINS"]
  serve["opencode serve :4098"]
  shared["Shared proxy sandbox<br/>(opencode-daytona-proxy)"]
  sharedMitm[":9340 MITM +<br/>secret injection"]
  sharedLlm[":3000 LLM proxy +<br/>/tunnel WS bridge"]
  sharedAdmin[":9341 admin<br/>(127.0.0.1 only)"]
  internet[Upstream hosts]

  cwdDir -->|"git worktree add + overlay dirty"| wt
  wt -->|"seed: rsync over ssh"| ws
  ws -->|"pull driver<br/>(on-demand or continuous)"| wt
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
- **Local worktree** is created with `git worktree add --no-checkout -b
  opencode/<slug> <dir> HEAD` + `git reset --hard HEAD`, then dirty +
  untracked files from cwd are byte-copied on top. The worktree directory
  is what opencode sees as the workspace "home" on disk
  (`WorkspaceInfo.directory`). It is left in place by default on `remove()`
  so you can `git merge opencode/<slug>` into your main branch when
  you're done. Flip `daytona.worktree.removeOnWorkspaceRemove` if you
  want the plugin to clean it up automatically.
- **Pull driver** owns the sandbox → worktree direction. Default is
  `continuous` mode: it ticks every `syncIntervalMs` (default 5s) in
  the background, coalescing overlapping ticks behind a single
  in-flight rsync so a slow pull can't stack up a queue of stale ones.
  Transient failures are logged but never kill the session. The
  alternative `on-demand` mode has no timer — pulls run only on
  workspace teardown (`autoPullOnRemove`) and when the adaptor's
  exported `pullFromSandbox(info)` entrypoint is invoked externally.
  Opencode's workspace adaptor interface (`configure` / `create` /
  `remove` / `target`) provides no lifecycle hook it would call for
  this automatically, so `continuous` is the only mode that keeps
  the host worktree in parity with the sandbox during a live session.
- **Sandbox git setup** (`daytona.worktree.seedGit`) makes sure the
  agent inside the sandbox sees a real `.git` so `git status`,
  `git log`, `git diff`, and `git commit` all work:
  - **`auto`** *(default)*: probe `git ls-remote origin <branch>` on
    the host. If the remote has the same commit as the worktree,
    `sandbox.git.clone(origin, root, <branch>)` runs in the sandbox
    (fast — origin's packs are reused). On probe miss or clone
    failure, fall through to bundle.
  - **`bundle`**: always ship a shallow (depth-1) `git bundle` from
    the worktree. The host creates the bundle (`git clone --depth=1
    --local --branch <opencode/slug>` + `git bundle create`), uploads
    it to the sandbox, and runs `git init && git bundle unbundle &&
    git symbolic-ref HEAD && git reset --mixed`. Self-contained — no
    network from sandbox to origin required, matches the worktree's
    exact HEAD commit.
  - **`clone`**: force the clone path; throws if it fails. Use when
    you know origin is reachable via the MITM'd PAT.
  - **`none`**: skip git setup entirely. Sandbox ends up as plain
    files with no `.git`.

  In both working modes the sandbox lands on branch
  `opencode/<slug>` with `remote.origin.url` set so `git push` still
  flows through the MITM — and `user.name`/`user.email` are carried
  over from the host's global git config. The clone branch also runs
  an explicit `rm -f` for files the host deleted relative to HEAD, so
  the sandbox's `git status` accurately reports them as deleted
  (rsync with `--files-from` can't do that on its own).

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
npm test           # unit + integration tests (in-memory fake provider)
npm run test:rust  # Rust unit + integration tests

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
- In-sandbox commits made by the agent are **not** automatically
  fetched back into the worktree — only working-tree files are. If the
  agent `git commit`-s inside the sandbox and you want that commit on
  the host, push it to origin from the sandbox (`git push`) and
  `git fetch` into the worktree. Future work may add a `git fetch` leg
  to the pull driver behind the same `PullDriver` interface.

## License

MIT — see [LICENSE](LICENSE).
