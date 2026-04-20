import { describe, it, expect } from "vitest";
import { buildSandboxEnv } from "../../src/adaptor.js";
import type { DaytonaPluginConfig } from "../../src/config.js";

const baseCfg: DaytonaPluginConfig["daytona"] = {
  api: { key: "dk", url: "https://app.daytona.io/api" },
  workspace: { snapshot: "s" },
  proxy: { sandboxName: "p", snapshot: "px", autoStopMinutes: 60 },
  providers: {
    anthropic: { apiKey: "real-anthropic" },
    openai: { apiKey: "real-openai" },
  },
  secrets: [],
  git: {},
  sync: { extraIgnore: [], forceSync: [] },
  worktree: {
    syncMode: "on-demand",
    syncIntervalMs: 5000,
        seedGit: "auto",
    autoPullOnRemove: true,
    removeOnWorkspaceRemove: false,
  },
};

const baseProxy = {
  llmProxyUrl: "https://llm.proxy",
  adminToken: "bearer-tok",
  caCertPath: "/tmp/opencode-daytona-ca.pem",
};

describe("adaptor/buildSandboxEnv", () => {
  it("sets OPENCODE_EXPERIMENTAL_WORKSPACES and OPENCODE_WORKSPACE_ID", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.OPENCODE_EXPERIMENTAL_WORKSPACES).toBe("true");
    expect(env.OPENCODE_WORKSPACE_ID).toBe("wk-1");
  });

  it("routes HTTPS_PROXY + HTTP_PROXY at the in-workspace Rust proxy", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:9339");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:9339");
    expect(env.NO_PROXY).toContain("127.0.0.1");
  });

  it("allows overriding the local proxy port", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
      localProxyPort: 12345,
    });
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:12345");
  });

  it("provider keys are the adminToken, never the real key", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.ANTHROPIC_API_KEY).toBe("bearer-tok");
    expect(env.ANTHROPIC_API_KEY).not.toBe("real-anthropic");
    expect(env.OPENAI_API_KEY).toBe("bearer-tok");
    expect(env.OPENAI_API_KEY).not.toBe("real-openai");
  });

  it("points ANTHROPIC_BASE_URL / OPENAI_BASE_URL at the shared LLM proxy", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("https://llm.proxy/llm-proxy/anthropic/v1");
    expect(env.OPENAI_BASE_URL).toBe("https://llm.proxy/llm-proxy/openai/v1");
  });

  it("points NODE_EXTRA_CA_CERTS at the uploaded CA path", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/opencode-daytona-ca.pem");
  });

  it("does NOT include OPENCODE_AUTH_CONTENT (would leak host auth)", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: baseProxy,
    });
    expect(env.OPENCODE_AUTH_CONTENT).toBeUndefined();
  });

  it("injects a GITHUB_TOKEN placeholder when a github.com secret is configured", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: {
        ...baseCfg,
        secrets: [
          {
            name: "GITHUB_TOKEN",
            domain: "github.com",
            authType: "basic",
            value: "x-access-token:ghp_real",
          },
        ],
      },
      proxy: baseProxy,
    });
    expect(env.GITHUB_TOKEN).toBeDefined();
    expect(env.GITHUB_TOKEN).not.toContain("ghp_real");
    expect(env.GITHUB_TOKEN).toContain("placeholder");
  });
});
