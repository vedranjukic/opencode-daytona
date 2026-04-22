import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalProxyDaemon,
  pickFreePort,
  hostArchKey,
} from "../../../src/local/proxy-daemon.js";
import type { DaytonaPluginConfig } from "../../../src/config.js";

function makeBaseCfg(): DaytonaPluginConfig["daytona"] {
  return {
    api: { key: "k", url: "https://example.test" },
    workspace: {
      snapshot: "test:latest",
      root: "/workspace",
      autoStopMinutes: 60,
      autoArchiveMinutes: 0,
    },
    proxy: {
      sandboxName: "proxy-shared",
      snapshot: "proxy:latest",
      autoStopMinutes: 60,
    },
    providers: { anthropic: { apiKey: "ant-123" } },
    secrets: [
      { name: "STRIPE_KEY", domain: "api.stripe.com", authType: "bearer", value: "sk_test" },
    ],
    git: {},
    sync: { extraIgnore: [], forceSync: [] },
    worktree: {
      syncMode: "continuous",
      syncIntervalMs: 5000,
      seedGit: "auto",
      autoPullOnRemove: true,
      removeOnWorkspaceRemove: false,
    },
  };
}

describe("LocalProxyDaemon (skipSpawn mode)", () => {
  const cleanup: LocalProxyDaemon[] = [];
  afterEach(async () => {
    for (const d of cleanup) await d.shutdown();
    cleanup.length = 0;
  });

  it("returns a handle with host-gateway-rewritten URLs and a CA path", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oc-proxy-daemon-"));
    const daemon = new LocalProxyDaemon({
      config: makeBaseCfg(),
      hostGateway: "host.docker.internal",
      cacheDir,
      skipSpawn: true,
    });
    cleanup.push(daemon);

    const h1 = await daemon.acquire();
    expect(h1.mitmProxyUrl).toMatch(/^http:\/\/host\.docker\.internal:\d+$/);
    expect(h1.llmProxyBaseUrl).toMatch(/^http:\/\/host\.docker\.internal:\d+$/);
    expect(h1.adminToken).toMatch(/^oc-local-/);
    expect(h1.caCertPem).toMatch(/BEGIN CERTIFICATE/);
    expect(h1.caCertPath.endsWith("ca.crt")).toBe(true);
  });

  it("refcounts acquire/release so the daemon survives create/remove cycles", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oc-proxy-daemon-"));
    const daemon = new LocalProxyDaemon({
      config: makeBaseCfg(),
      hostGateway: "host.docker.internal",
      cacheDir,
      skipSpawn: true,
    });
    cleanup.push(daemon);

    const h1 = await daemon.acquire();
    const h2 = await daemon.acquire();
    expect(daemon.activeRefs).toBe(2);

    // Same mitm port across acquires — it's the same daemon state.
    expect(h1.mitmProxyUrl).toBe(h2.mitmProxyUrl);

    await h1.release();
    expect(daemon.activeRefs).toBe(1);
    // Second release of the same handle is a no-op.
    await h1.release();
    expect(daemon.activeRefs).toBe(1);

    await h2.release();
    expect(daemon.activeRefs).toBe(0);
  });

  it("rejects acquire() after shutdown()", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oc-proxy-daemon-"));
    const daemon = new LocalProxyDaemon({
      config: makeBaseCfg(),
      hostGateway: "host.docker.internal",
      cacheDir,
      skipSpawn: true,
    });
    await daemon.shutdown();
    await expect(daemon.acquire()).rejects.toThrow(/after shutdown/);
  });
});

describe("hostArchKey", () => {
  it("returns a non-empty known key for the current platform", () => {
    const k = hostArchKey();
    expect(["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"]).toContain(k);
  });
});

describe("pickFreePort", () => {
  it("returns a port in the ephemeral range", async () => {
    const p = await pickFreePort();
    expect(p).toBeGreaterThan(1024);
    expect(p).toBeLessThan(65536);
  });

  it("returns distinct ports on successive calls (very likely)", async () => {
    const [a, b, c] = await Promise.all([pickFreePort(), pickFreePort(), pickFreePort()]);
    const set = new Set([a, b, c]);
    // Two of the three may coincide if the OS reused a port, but
    // three-in-a-row is exceedingly unlikely.
    expect(set.size).toBeGreaterThanOrEqual(2);
  });
});
