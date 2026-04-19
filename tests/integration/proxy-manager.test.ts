import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { ProxyManager } from "../../src/proxy/manager.js";
import type { DaytonaPluginConfig } from "../../src/config.js";

const cfg: DaytonaPluginConfig["daytona"] = {
  api: { key: "k", url: "https://app.daytona.io/api" },
  workspace: { snapshot: "s" },
  proxy: { sandboxName: "opencode-proxy-shared", snapshot: "proxy:latest", autoStopMinutes: 60 },
  providers: {
    anthropic: { apiKey: "real-a" },
    openai: { apiKey: "real-o" },
  },
  secrets: [
    { name: "STRIPE", domain: "api.stripe.com", authType: "bearer", value: "sk_real" },
  ],
  sync: { extraIgnore: [], forceSync: [] },
};

describe("proxy/manager", () => {
  let provider: FakeSandboxProvider;
  let mgr: ProxyManager;
  beforeEach(() => {
    provider = new FakeSandboxProvider();
  });
  afterEach(async () => {
    await mgr?.shutdown();
    await provider.shutdown();
  });

  it("ensureRunning() provisions a proxy sandbox on first call", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    const endpoints = await mgr.ensureRunning();
    expect(endpoints.llmProxyUrl).toMatch(/^http/);
    expect(endpoints.secretsProxyUrl).toMatch(/^http/);
    expect(endpoints.caCertPem).toContain("BEGIN CERTIFICATE");

    const proxyBoxes = [...provider.sandboxes.values()].filter(
      (s) => s.labels?.role === "proxy",
    );
    expect(proxyBoxes.length).toBe(1);
    expect(proxyBoxes[0].name).toBe("opencode-proxy-shared");
  });

  it("ensureRunning() reuses an existing proxy sandbox across calls", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    await mgr.ensureRunning();
    await mgr.ensureRunning();
    const proxyBoxes = [...provider.sandboxes.values()].filter(
      (s) => s.labels?.role === "proxy",
    );
    expect(proxyBoxes.length).toBe(1);
  });

  it("restarts a stopped proxy sandbox", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    await mgr.ensureRunning();
    const sbx = [...provider.sandboxes.values()].find((s) => s.labels?.role === "proxy")!;
    sbx.state = "stopped";
    await mgr.ensureRunning();
    expect(sbx.state).toBe("started");
  });

  it("CA cert is deterministic after the first generation (cached on disk)", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    const a = await mgr.ensureRunning();
    const b = await mgr.ensureRunning();
    expect(a.caCertPem).toBe(b.caCertPem);
  });
});
