/**
 * opencode-daytona — OpenCode experimental_workspace plugin.
 *
 * Registers a "daytona" workspace type whose `create` provisions a Daytona
 * sandbox, seeds it with the user's code, runs `opencode serve`, and routes
 * the local OpenCode client to that sandbox over a stable loopback URL.
 *
 * See README.md for the opencode.jsonc configuration schema.
 */

import type { Plugin } from "@opencode-ai/plugin";
import type { DaytonaPluginConfig } from "./config.js";

// NOTE: all non-type imports happen *inside* the plugin function via
// dynamic `await import(...)`. Opencode ships as a Bun-compiled binary,
// and Bun's ESM linker wraps statically-imported bindings from this
// module through a live-binding proxy that silently mangles classes
// ("Cannot call a class constructor X without |new|") and destructured
// argument objects ("undefined is not an object evaluating opts.config").
// Deferring via dynamic import returns a fresh module namespace object
// that isn't subject to that wrapper.
export type { DaytonaPluginConfig } from "./config.js";

const plugin: Plugin = async (input, options) => {
  const { loadConfig } = await import("./config.js");
  const { createDaytonaAdaptor } = await import("./adaptor.js");
  const { DaytonaSandboxProvider } = await import("./providers/daytona.js");

  const raw = resolveConfigInput(options);
  const cfg: DaytonaPluginConfig = raw ? loadConfig(raw) : stubConfig();

  const provider = new DaytonaSandboxProvider({
    apiKey: cfg.daytona.api.key,
    apiUrl: cfg.daytona.api.url,
  });

  const cwd = input.directory ?? process.cwd();
  const adaptor = createDaytonaAdaptor({ config: cfg, provider, cwd });

  input.experimental_workspace.register("daytona", adaptor);

  return {};
};

export default plugin;

/**
 * The plugin options blob in `opencode.jsonc` typically looks like:
 *   "plugin": [["opencode-daytona", { "daytona": { ... } }]]
 * which arrives here as `options`. If the user instead has a top-level
 * `daytona` key in the config file, OpenCode may pass us the whole
 * config; we handle either shape gracefully.
 */
function resolveConfigInput(options?: unknown): unknown | null {
  if (!options || typeof options !== "object") return null;
  const obj = options as Record<string, unknown>;
  if ("daytona" in obj) return obj;
  // Maybe the user passed the contents of `daytona` directly.
  if ("api" in obj || "workspace" in obj) return { daytona: obj };
  return null;
}

/**
 * Fallback stub config used when the plugin is loaded without options at
 * all (test harness, first-time `configure` flow). Fails loudly at
 * `create()` time but still allows the adaptor to register so OpenCode's
 * UI can show us.
 */
function stubConfig(): DaytonaPluginConfig {
  return {
    daytona: {
      api: { key: "__unset__", url: "https://app.daytona.io/api" },
      workspace: {
        snapshot: "opencode-default:latest",
        root: "/home/daytona/workspace",
        autoStopMinutes: 60,
        autoArchiveMinutes: 0,
      },
      proxy: {
        sandboxName: "opencode-proxy-shared",
        snapshot: "opencode-proxy:latest",
        autoStopMinutes: 60,
      },
      providers: {},
      secrets: [],
      git: {},
      sync: { extraIgnore: [], forceSync: [] },
      worktree: {
        syncMode: "continuous",
        syncIntervalMs: 5000,
        seedGit: "auto",
        autoPullOnRemove: true,
        removeOnWorkspaceRemove: false,
      },
    },
  };
}
