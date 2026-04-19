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
  sync: { extraIgnore: [], forceSync: [] },
};

describe("adaptor/buildSandboxEnv", () => {
  it("sets OPENCODE_EXPERIMENTAL_WORKSPACES and OPENCODE_WORKSPACE_ID", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: {
        llmProxyUrl: "https://llm.proxy/",
        secretsProxyUrl: "https://secrets.proxy/",
        caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
      },
    });
    expect(env.OPENCODE_EXPERIMENTAL_WORKSPACES).toBe("true");
    expect(env.OPENCODE_WORKSPACE_ID).toBe("wk-1");
  });

  it("inserts placeholder provider keys (NEVER the real ones)", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: {
        llmProxyUrl: "https://llm.proxy/",
        secretsProxyUrl: "https://secrets.proxy/",
        caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
      },
    });
    expect(env.ANTHROPIC_API_KEY).toBeDefined();
    expect(env.ANTHROPIC_API_KEY).not.toBe("real-anthropic");
    expect(env.OPENAI_API_KEY).toBeDefined();
    expect(env.OPENAI_API_KEY).not.toBe("real-openai");
  });

  it("points provider base URLs at the LLM proxy", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: {
        llmProxyUrl: "https://llm.proxy/",
        secretsProxyUrl: "https://secrets.proxy/",
        caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
      },
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("https://llm.proxy/anthropic");
    expect(env.OPENAI_BASE_URL).toBe("https://llm.proxy/openai");
  });

  it("configures HTTPS_PROXY and NODE_EXTRA_CA_CERTS for the secrets MITM proxy", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: {
        llmProxyUrl: "https://llm.proxy/",
        secretsProxyUrl: "https://secrets.proxy/",
        caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
      },
    });
    expect(env.HTTPS_PROXY).toBe("https://secrets.proxy/");
    expect(env.NODE_EXTRA_CA_CERTS).toBe(
      "/usr/local/share/ca-certificates/opencode-proxy.crt",
    );
  });

  it("does NOT include OPENCODE_AUTH_CONTENT (would leak host auth)", () => {
    const env = buildSandboxEnv({
      workspaceId: "wk-1",
      config: baseCfg,
      proxy: {
        llmProxyUrl: "https://llm.proxy/",
        secretsProxyUrl: "https://secrets.proxy/",
        caCertPath: "/usr/local/share/ca-certificates/opencode-proxy.crt",
      },
    });
    expect(env.OPENCODE_AUTH_CONTENT).toBeUndefined();
  });
});
