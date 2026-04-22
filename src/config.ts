/**
 * Plugin configuration schema + loader.
 *
 * Reads the `daytona` key out of `opencode.jsonc` (or wherever the plugin
 * options are supplied from) and validates it with Zod. Supports the
 * `{env:VAR}` placeholder syntax recursively so users can keep secrets in
 * env vars while still using a declarative config.
 */

import { z } from "zod";

export const ProviderKeySchema = z.object({
  apiKey: z.string().min(1),
});

export const SecretSchema = z.object({
  name: z.string().min(1),
  domain: z.string().min(1),
  authType: z
    .enum(["bearer", "apiKey", "basic", "header"])
    .default("bearer"),
  /** For `header` auth type, the header name. */
  header: z.string().optional(),
  value: z.string().min(1),
});

export const DaytonaSectionSchema = z
  .object({
    api: z.object(
      {
        key: z.string().min(1, "daytona.api.key is required"),
        url: z.string().url().default("https://app.daytona.io/api"),
      },
      { required_error: "daytona.api.key is required" },
    ),
    workspace: z
      .object({
        snapshot: z.string().default("opencode-default:latest"),
        /**
         * Absolute path inside the sandbox where the user's code is
         * seeded and where `opencode serve` runs. Defaults to a path
         * under the `daytona` user's home so unprivileged snapshots
         * (e.g. `apex-default:*`) can write to it without sudo. Override
         * if your snapshot expects a different layout (e.g. `/workspace`
         * on the stock opencode images).
         */
        root: z
          .string()
          .regex(/^\//, "workspace.root must be an absolute path")
          .default("/home/daytona/workspace"),
        /**
         * Daytona auto-stop interval for the workspace sandbox, in
         * minutes. After this many minutes of inactivity the sandbox
         * is stopped (but retained — it can be restarted via
         * `target()`, which re-signs a fresh preview URL and boots it).
         *
         *   - `60` *(default)*: stop after an hour idle. Reasonable
         *                      balance of cost vs restart friction.
         *   - `0`:               never auto-stop. Sandbox runs
         *                        indefinitely; you pay for it until
         *                        you `remove()` the workspace.
         *   - `<n>` > 0:         that many minutes.
         */
        autoStopMinutes: z.number().int().nonnegative().default(60),
        /**
         * Daytona auto-archive interval in minutes. Archived sandboxes
         * cannot be ssh'd into or started without manual unarchive, so
         * we default to `0` which Daytona interprets as "maximum
         * interval allowed on your plan" (7 days on the public tier).
         * That's as close to "disable archive" as the SDK permits.
         *
         *   - `0` *(default)*: max interval (effectively disabled).
         *   - `<n>` > 0:       archive after N minutes idle. Users who
         *                      want aggressive cleanup can opt in.
         *
         * The Daytona SDK rejects negative values (`must be a
         * non-negative integer`), so disabling archive entirely isn't
         * possible — `0` is the least-aggressive option.
         */
        autoArchiveMinutes: z.number().int().nonnegative().default(0),
      })
      .default({
        snapshot: "opencode-default:latest",
        root: "/home/daytona/workspace",
        autoStopMinutes: 60,
        autoArchiveMinutes: 0,
      }),
    proxy: z
      .object({
        sandboxName: z.string().default("opencode-proxy-shared"),
        snapshot: z.string().default("opencode-proxy:latest"),
        autoStopMinutes: z.number().int().nonnegative().default(60),
      })
      .default({
        sandboxName: "opencode-proxy-shared",
        snapshot: "opencode-proxy:latest",
        autoStopMinutes: 60,
      }),
    providers: z
      .object({
        anthropic: ProviderKeySchema.optional(),
        openai: ProviderKeySchema.optional(),
      })
      .default({}),
    secrets: z.array(SecretSchema).default([]),
    git: z
      .object({
        /**
         * Personal access token used to authenticate the sandbox when
         * cloning / pushing to private GitHub repos and when calling
         * `api.github.com` (e.g. from `gh`). Normally supplied as
         * `"{env:GITHUB_TOKEN}"` so it never lives on disk. If left
         * unset, `loadConfig` falls back to `process.env.GITHUB_TOKEN`.
         * The real value never reaches the sandbox — it's injected by
         * the shared MITM proxy, while the workspace sees a placeholder.
         */
        githubToken: z.string().optional(),
      })
      .default({}),
    sync: z
      .object({
        extraIgnore: z.array(z.string()).default([]),
        forceSync: z.array(z.string()).default([]),
      })
      .default({ extraIgnore: [], forceSync: [] }),
    worktree: z
      .object({
        /**
         * Override the base dir that holds per-workspace worktrees.
         * Defaults to opencode's canonical `Global.Path.data/worktree`
         * location (see `defaultWorktreeRoot` in `./sync/worktree.ts`).
         */
        root: z.string().optional(),
        /**
         * How sandbox changes flow back to the local worktree.
         *
         *   - "continuous" (default): a polling driver ticks every
         *                   `syncIntervalMs` for the lifetime of the
         *                   workspace. A dirty-latch prevents overlapping
         *                   pulls from stacking up behind a slow rsync.
         *   - "on-demand":  no timer; pulls run only on lifecycle
         *                   boundaries (session end via
         *                   `autoPullOnRemove`) and when something calls
         *                   the adaptor's exported `pullFromSandbox(info)`
         *                   entrypoint. Opencode has no UI surface for
         *                   this today, so on-demand is effectively
         *                   "teardown-only" unless an external tool
         *                   drives the hook.
         *
         * The stock opencode workspace adaptor interface has zero
         * lifecycle hooks between `create()` and `remove()` — there is
         * no periodic sync callback it'll invoke for us — so continuous
         * polling is the only mechanism that keeps the host worktree
         * in rough parity with the sandbox during a live session.
         */
        syncMode: z.enum(["on-demand", "continuous"]).default("continuous"),
        /**
         * Interval between ticks in continuous mode. Clamped to a floor
         * (1000ms) to avoid rsync stampede. Ignored in on-demand mode.
         */
        syncIntervalMs: z.number().int().positive().default(5000),
        /**
         * How the sandbox gets its in-workspace `.git` at seed time.
         *
         *   - "auto"   *(default)*: if origin is set AND `git ls-remote`
         *              confirms the branch's HEAD sha matches the
         *              worktree's HEAD, try `sandbox.git.clone(origin)`.
         *              On probe miss or clone failure, fall through to
         *              bundle.
         *   - "clone"  force the clone path. Any failure throws — use
         *              only when you know origin is reachable from
         *              the sandbox (typically via the MITM'd PAT).
         *   - "bundle" force the shallow bundle path. Self-contained —
         *              works regardless of origin state.
         *   - "none"   skip git setup entirely. The sandbox ends up
         *              with plain files and no `.git` at all. Useful
         *              for debugging / known-throwaway workspaces.
         */
        seedGit: z
          .enum(["auto", "clone", "bundle", "none"])
          .default("auto"),
        /**
         * Run a final reverse-sync right before the sandbox is deleted.
         * Default true so no agent output is silently lost on workspace
         * removal. Disable for debugging / throwaway workspaces.
         */
        autoPullOnRemove: z.boolean().default(true),
        /**
         * Tear down the local worktree + branch when the workspace is
         * removed. Default false so the user keeps a git-mergeable
         * staging branch around to `git merge` / `git push` from.
         */
        removeOnWorkspaceRemove: z.boolean().default(false),
      })
      .default({
        syncMode: "continuous",
        syncIntervalMs: 5000,
        seedGit: "auto",
        autoPullOnRemove: true,
        removeOnWorkspaceRemove: false,
      }),
  })
  .passthrough();

// ── Container section (local Docker / Apple Container) ─────────────

/**
 * A single host ↔ container bind-mount entry supplied by the user on
 * top of the default worktree mount. `readOnly` defaults to `false`.
 */
export const ContainerMountSchema = z.object({
  hostPath: z.string().min(1),
  containerPath: z.string().min(1),
  readOnly: z.boolean().default(false),
});

export const ContainerSectionSchema = z
  .object({
    /**
     * Which local container runtime to use.
     *
     *   - "auto" *(default)*: prefer the Apple `container` CLI on
     *                         darwin when available, otherwise
     *                         fall back to `docker`.
     *   - "docker":           use the `docker` CLI explicitly.
     *   - "apple-container":  use the `container` CLI explicitly
     *                         (macOS 26+ Containerization framework).
     */
    runtime: z
      .enum(["auto", "docker", "apple-container"])
      .default("auto"),
    /** Image to run. User-built or pulled ahead of time. */
    image: z.string().default("opencode/workspace:latest"),
    /**
     * Absolute path inside the container where the worktree gets
     * bind-mounted and `opencode serve` runs.
     */
    workspaceRoot: z
      .string()
      .regex(/^\//, "container.workspaceRoot must be an absolute path")
      .default("/workspace"),
    /**
     * Host interface to publish the `opencode serve` port on. Loopback
     * by default so the server is only reachable from the local
     * machine.
     */
    publishHost: z.string().default("127.0.0.1"),
    /**
     * Additional bind-mounts beyond the worktree + CA cert mounts
     * the adaptor sets up automatically. Use for SSH keys, secret
     * configs, etc. the user wants available inside the container.
     */
    extraMounts: z.array(ContainerMountSchema).default([]),
    /**
     * Extra environment variables to inject into the container on
     * top of the adaptor-managed set (HTTPS_PROXY, ANTHROPIC_*, …).
     * User values win over adaptor defaults if the same key appears
     * in both.
     */
    extraEnv: z.record(z.string()).default({}),
  });

export type ContainerSection = z.infer<typeof ContainerSectionSchema>;
export type ContainerMount = z.infer<typeof ContainerMountSchema>;

export const DaytonaPluginConfigSchema = z
  .object({
    daytona: DaytonaSectionSchema,
    /**
     * Optional `container` workspace type. Absent from the parsed
     * config entirely when the user hasn't declared it, so the
     * plugin-registration code can gate on `cfg.container` without
     * booting a local daemon by accident.
     */
    container: ContainerSectionSchema.optional(),
  })
  .passthrough();

export type DaytonaPluginConfig = z.infer<typeof DaytonaPluginConfigSchema>;
export type Secret = z.infer<typeof SecretSchema>;

// ── {env:VAR} placeholder resolution ────────────────────────────────

const ENV_PATTERN = /^\{env:([A-Z_][A-Z0-9_]*)\}$/;

/**
 * Walks a JSON-like object, replacing any string that is *exactly*
 * `{env:FOO}` with `process.env.FOO ?? ""`. Non-matching strings are left
 * untouched. Arrays and plain objects recurse; other types pass through.
 */
export function resolveEnvPlaceholders<T>(input: T): T {
  return walk(input) as T;
}

function walk(v: unknown): unknown {
  if (typeof v === "string") {
    const m = ENV_PATTERN.exec(v);
    if (m) return process.env[m[1]] ?? "";
    return v;
  }
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = walk(val);
    }
    return out;
  }
  return v;
}

/**
 * Parse and validate a raw JSON value (typically the whole
 * `opencode.jsonc` contents) into a strongly-typed config. Resolves
 * `{env:VAR}` placeholders first.
 */
export function loadConfig(raw: unknown): DaytonaPluginConfig {
  const resolved = resolveEnvPlaceholders(raw);
  const result = DaytonaPluginConfigSchema.safeParse(resolved);
  if (!result.success) {
    const issues = result.error.issues.map((i) => {
      const path = i.path.length ? i.path.join(".") : "(root)";
      return `${path}: ${i.message}`;
    });
    throw new Error(
      `opencode-daytona: invalid config\n  - ${issues.join("\n  - ")}`,
    );
  }
  // Implicit env fallback for GITHUB_TOKEN: users who already export the
  // variable shouldn't need to touch opencode.jsonc. An empty string from
  // an unset `{env:GITHUB_TOKEN}` placeholder is treated as "not set" so
  // the fallback still kicks in.
  if (!result.data.daytona.git.githubToken && process.env.GITHUB_TOKEN) {
    result.data.daytona.git.githubToken = process.env.GITHUB_TOKEN;
  }
  return result.data;
}
