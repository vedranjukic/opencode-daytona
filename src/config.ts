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
      })
      .default({
        snapshot: "opencode-default:latest",
        root: "/home/daytona/workspace",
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
  })
  .passthrough();

export const DaytonaPluginConfigSchema = z.object({
  daytona: DaytonaSectionSchema,
});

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
