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
    expect(endpoints.tunnelWsUrl).toMatch(/^wss?:\/\/.*\/tunnel$/);
    expect(endpoints.adminToken).toMatch(/^oc-proxy-/);
    expect(endpoints.caCertPem).toContain("BEGIN CERTIFICATE");

    const proxyBoxes = [...provider.sandboxes.values()].filter(
      (s) => s.labels?.role === "proxy",
    );
    expect(proxyBoxes.length).toBe(1);
    expect(proxyBoxes[0].name).toBe("opencode-proxy-shared");
  });

  it("provisions with env vars containing CA + token, but NOT real keys/secrets", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    await mgr.ensureRunning();
    const sbx = [...provider.sandboxes.values()].find((s) => s.labels?.role === "proxy")!;

    // Static env — CA + bearer + ports.
    expect(sbx.envVars.CA_CERT_PEM).toContain("BEGIN CERTIFICATE");
    expect(sbx.envVars.CA_KEY_PEM).toMatch(/PRIVATE KEY/);
    expect(sbx.envVars.PROXY_AUTH_TOKEN).toMatch(/^oc-proxy-/);
    expect(sbx.envVars.ADMIN_PORT).toBe("9341");
    expect(sbx.envVars.MITM_PROXY_PORT).toBe("9340");
    expect(sbx.envVars.PROXY_PORT).toBe("3000");

    // Secret leakage checks — nothing sensitive at creation time.
    const envBlob = Object.entries(sbx.envVars).map(([k, v]) => `${k}=${v}`).join("\n");
    expect(envBlob).not.toContain("real-a");
    expect(envBlob).not.toContain("real-o");
    expect(envBlob).not.toContain("sk_real");
  });

  it("starts the Rust binary as a supervised session with server-mode env", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    await mgr.ensureRunning();
    const sbx = [...provider.sandboxes.values()].find((s) => s.labels?.role === "proxy")!;
    const serverSession = sbx.sessionLog.find(
      (c) => c.session === "proxy-server" && c.command !== "__created__",
    );
    expect(serverSession, "proxy-server session command must be scheduled").toBeTruthy();
    const cmd = serverSession!.command;
    // shellEscape nests: the whole script is single-quoted for `bash -lc`,
    // so inner single quotes appear as `'\''`.
    expect(cmd).toContain("export CA_CERT_PEM=");
    expect(cmd).toContain("export CA_KEY_PEM=");
    expect(cmd).toContain("export PROXY_AUTH_TOKEN='\\''oc-proxy-");
    expect(cmd).toContain("export MITM_PROXY_PORT='\\''9340'\\''");
    expect(cmd).toContain("export PROXY_PORT='\\''3000'\\''");
    expect(cmd).toContain("export ADMIN_PORT='\\''9341'\\''");
    // The binary is invoked inside a crash-loop. The path is either
    // the pre-baked `/usr/local/bin/opencode-daytona-proxy` or the
    // uploaded `$HOME/.opencode-daytona/proxy` fallback — both count
    // so the regex allows either shape.
    expect(cmd).toMatch(
      /while true; do[\s\S]*(opencode-daytona-proxy|\.opencode-daytona\/proxy)[\s\S]*done/,
    );
  });

  it("pushes keys + secrets post-start via the binary's push-config subcommand", async () => {
    mgr = new ProxyManager({ provider, config: cfg });
    await mgr.ensureRunning();
    const sbx = [...provider.sandboxes.values()].find((s) => s.labels?.role === "proxy")!;

    // The admin body is staged at /tmp/opencode-daytona-admin.json.
    const staged = sbx.files.get("/tmp/opencode-daytona-admin.json");
    expect(staged).toBeDefined();
    const body = JSON.parse(staged!.toString("utf8"));
    expect(body.keys.anthropic).toBe("real-a");
    expect(body.keys.openai).toBe("real-o");
    expect(body.secrets).toHaveLength(1);
    expect(body.secrets[0].value).toBe("sk_real");

    // The push-config invocation sets the bearer + admin port via env
    // (so they don't appear in /proc/<pid>/cmdline) and invokes the
    // proxy binary's own subcommand — no `curl` / `wget` dependency.
    const cmd = sbx.execLog.find((c) => c.includes("push-config"));
    expect(cmd).toBeDefined();
    expect(cmd!).toContain("PROXY_AUTH_TOKEN='oc-proxy-");
    expect(cmd!).toContain("ADMIN_PORT=9341");
    expect(cmd!).toContain("push-config '/tmp/opencode-daytona-admin.json'");
    expect(cmd!).toMatch(/shred -u|rm -f/);
    expect(cmd!).not.toContain("curl ");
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

  it(
    "recovers PROXY_AUTH_TOKEN from an existing sandbox on host restart " +
      "(fresh manager re-attach) so /admin/config pushes still authenticate",
    async () => {
      // First run: provision the sandbox and capture its token.
      mgr = new ProxyManager({ provider, config: cfg });
      const first = await mgr.ensureRunning();
      await mgr.shutdown();

      // Simulate a host restart: brand-new manager, same provider (so
      // findExisting() returns the already-provisioned proxy sandbox).
      mgr = new ProxyManager({ provider, config: cfg });
      const second = await mgr.ensureRunning();

      expect(second.adminToken).toBe(first.adminToken);

      // And the push-config invocation uses the RECOVERED token, not a
      // fresh random one — which is the whole point: the running binary
      // inside the sandbox only knows the original token.
      const sbx = [...provider.sandboxes.values()].find(
        (s) => s.labels?.role === "proxy",
      )!;
      const pushCmds = sbx.execLog.filter((c) => c.includes("push-config"));
      expect(pushCmds.length).toBeGreaterThanOrEqual(2);
      for (const cmd of pushCmds) {
        expect(cmd).toContain(`PROXY_AUTH_TOKEN='${first.adminToken}'`);
      }
    },
  );
});
