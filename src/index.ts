/**
 * opencode-daytona — OpenCode experimental_workspace plugin.
 *
 * Registers up to two workspace types from the same plugin module:
 *
 *   - "daytona" *(always)*: provisions a Daytona sandbox, seeds it
 *     with the user's code, runs `opencode serve`, and routes the
 *     local OpenCode client to that sandbox over a stable loopback
 *     URL.
 *   - "container" *(when `container` section present in config)*:
 *     spins up a local container (Docker or Apple Container —
 *     selected by `container.runtime`), bind-mounts the user's
 *     worktree, and routes LLM/secrets through a host-side
 *     rust-proxy daemon.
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

  const cwd = input.directory ?? process.cwd();

  // Daytona is always registered so the plugin shows up in opencode's
  // UI even before the user has configured an API key. The stub config
  // fails loudly at `create()` time; `configure` / `target` still work
  // for introspection.
  const daytonaProvider = new DaytonaSandboxProvider({
    apiKey: cfg.daytona.api.key,
    apiUrl: cfg.daytona.api.url,
  });
  const daytonaAdaptor = createDaytonaAdaptor({
    config: cfg,
    provider: daytonaProvider,
    cwd,
  });
  input.experimental_workspace.register("daytona", daytonaAdaptor);

  // Container (local Docker / Apple Container) — opt-in via config.
  // Constructing the adaptor asynchronously resolves the runtime and
  // the host-bridge gateway up-front, so a missing CLI surfaces at
  // plugin-init time (clean error) rather than on first create().
  if (cfg.container) {
    try {
      const { createContainerAdaptor } = await import("./local/container.js");
      const containerAdaptor = await createContainerAdaptor({
        config: cfg,
        cwd,
      });
      input.experimental_workspace.register("container", containerAdaptor);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[opencode-daytona] failed to register container workspace type:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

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
  if ("daytona" in obj || "container" in obj) return obj;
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
