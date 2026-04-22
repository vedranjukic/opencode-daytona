import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { loadConfig, resolveEnvPlaceholders } from "../../src/config.js";

describe("config", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved.DAYTONA_API_KEY = process.env.DAYTONA_API_KEY;
    saved.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    saved.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("resolves {env:VAR} placeholders", () => {
    process.env.DAYTONA_API_KEY = "dayt-123";
    process.env.ANTHROPIC_API_KEY = "ant-456";
    const resolved = resolveEnvPlaceholders({
      a: "{env:DAYTONA_API_KEY}",
      nested: { b: "{env:ANTHROPIC_API_KEY}", c: "literal" },
      arr: ["{env:DAYTONA_API_KEY}", "x"],
    });
    expect(resolved).toEqual({
      a: "dayt-123",
      nested: { b: "ant-456", c: "literal" },
      arr: ["dayt-123", "x"],
    });
  });

  it("leaves undefined env vars as empty strings", () => {
    delete process.env.DEFINITELY_NOT_SET;
    const resolved = resolveEnvPlaceholders({ a: "{env:DEFINITELY_NOT_SET}" });
    expect(resolved).toEqual({ a: "" });
  });

  it("parses a valid daytona config block", () => {
    const raw = {
      daytona: {
        api: { key: "k", url: "https://app.daytona.io/api" },
        workspace: { snapshot: "opencode:latest" },
        proxy: { sandboxName: "p", snapshot: "proxy:latest", autoStopMinutes: 60 },
        providers: { anthropic: { apiKey: "a" } },
        secrets: [{ name: "S", domain: "api.stripe.com", authType: "bearer", value: "v" }],
        sync: { extraIgnore: ["a/"], forceSync: ["b/"] },
      },
    };
    const cfg = loadConfig(raw);
    expect(cfg.daytona.api.key).toBe("k");
    expect(cfg.daytona.providers.anthropic?.apiKey).toBe("a");
    expect(cfg.daytona.secrets).toHaveLength(1);
    expect(cfg.daytona.sync.extraIgnore).toEqual(["a/"]);
    expect(cfg.daytona.sync.forceSync).toEqual(["b/"]);
  });

  it("applies sensible defaults", () => {
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.api.url).toMatch(/daytona/);
    expect(cfg.daytona.proxy.sandboxName).toBeTruthy();
    expect(cfg.daytona.sync.extraIgnore).toEqual([]);
    expect(cfg.daytona.sync.forceSync).toEqual([]);
  });

  it("rejects config missing daytona.api.key", () => {
    expect(() => loadConfig({ daytona: {} })).toThrow(/api.*key/i);
  });

  it("rejects invalid secrets shape", () => {
    expect(() =>
      loadConfig({
        daytona: {
          api: { key: "k" },
          secrets: [{ name: "X" }],
        },
      }),
    ).toThrow();
  });

  it("falls back to process.env.GITHUB_TOKEN when git.githubToken is unset", () => {
    process.env.GITHUB_TOKEN = "ghp_from_env";
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.git.githubToken).toBe("ghp_from_env");
  });

  it("falls back to process.env.GITHUB_TOKEN when {env:GITHUB_TOKEN} resolves to empty", () => {
    process.env.GITHUB_TOKEN = "ghp_real";
    // Simulate a config with an unresolved placeholder by clearing env
    // before `resolveEnvPlaceholders` runs. Easiest: pre-resolve to ""
    // manually to model the edge case.
    const cfg = loadConfig({
      daytona: { api: { key: "k" }, git: { githubToken: "" } },
    });
    expect(cfg.daytona.git.githubToken).toBe("ghp_real");
  });

  it("leaves git.githubToken undefined when neither config nor env is set", () => {
    delete process.env.GITHUB_TOKEN;
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.git.githubToken).toBeUndefined();
  });

  it("preserves an explicit git.githubToken even when env is also set", () => {
    process.env.GITHUB_TOKEN = "ghp_env_value";
    const cfg = loadConfig({
      daytona: { api: { key: "k" }, git: { githubToken: "ghp_explicit" } },
    });
    expect(cfg.daytona.git.githubToken).toBe("ghp_explicit");
  });

  it("defaults daytona.worktree.seedGit to 'auto'", () => {
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.worktree.seedGit).toBe("auto");
  });

  it("defaults daytona.worktree.syncMode to 'continuous' (only mode that actually syncs during a live session)", () => {
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.worktree.syncMode).toBe("continuous");
    expect(cfg.daytona.worktree.syncIntervalMs).toBe(5000);
    expect(cfg.daytona.worktree.autoPullOnRemove).toBe(true);
  });

  it("defaults workspace autoStopMinutes to 60 and autoArchiveMinutes to 0 (=max)", () => {
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.daytona.workspace.autoStopMinutes).toBe(60);
    expect(cfg.daytona.workspace.autoArchiveMinutes).toBe(0);
  });

  it("accepts 0 for workspace.autoStopMinutes (never auto-stop)", () => {
    const cfg = loadConfig({
      daytona: { api: { key: "k" }, workspace: { autoStopMinutes: 0 } },
    });
    expect(cfg.daytona.workspace.autoStopMinutes).toBe(0);
  });

  it("rejects negative workspace.autoStopMinutes / autoArchiveMinutes", () => {
    expect(() =>
      loadConfig({
        daytona: { api: { key: "k" }, workspace: { autoStopMinutes: -1 } },
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        daytona: { api: { key: "k" }, workspace: { autoArchiveMinutes: -5 } },
      }),
    ).toThrow();
  });

  it("accepts all four daytona.worktree.seedGit values", () => {
    for (const mode of ["auto", "clone", "bundle", "none"] as const) {
      const cfg = loadConfig({
        daytona: { api: { key: "k" }, worktree: { seedGit: mode } },
      });
      expect(cfg.daytona.worktree.seedGit).toBe(mode);
    }
  });

  it("rejects unknown daytona.worktree.seedGit values", () => {
    expect(() =>
      loadConfig({
        daytona: { api: { key: "k" }, worktree: { seedGit: "bogus" } },
      }),
    ).toThrow();
  });

  it("leaves config.container undefined when omitted (no implicit container runtime)", () => {
    const cfg = loadConfig({ daytona: { api: { key: "k" } } });
    expect(cfg.container).toBeUndefined();
  });

  it("parses a minimal container section and applies field defaults", () => {
    const cfg = loadConfig({
      daytona: { api: { key: "k" } },
      container: {},
    });
    expect(cfg.container).toBeDefined();
    expect(cfg.container!.runtime).toBe("auto");
    expect(cfg.container!.image).toBe("opencode/workspace:latest");
    expect(cfg.container!.workspaceRoot).toBe("/workspace");
    expect(cfg.container!.publishHost).toBe("127.0.0.1");
    expect(cfg.container!.extraMounts).toEqual([]);
    expect(cfg.container!.extraEnv).toEqual({});
  });

  it("rejects a relative container.workspaceRoot", () => {
    expect(() =>
      loadConfig({
        daytona: { api: { key: "k" } },
        container: { workspaceRoot: "relative/path" },
      }),
    ).toThrow();
  });

  it("rejects unknown container.runtime values", () => {
    expect(() =>
      loadConfig({
        daytona: { api: { key: "k" } },
        container: { runtime: "podman" },
      }),
    ).toThrow();
  });

  it("accepts all three container.runtime values", () => {
    for (const runtime of ["auto", "docker", "apple-container"] as const) {
      const cfg = loadConfig({
        daytona: { api: { key: "k" } },
        container: { runtime },
      });
      expect(cfg.container!.runtime).toBe(runtime);
    }
  });
});
