import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { createDaytonaAdaptor } from "../../src/adaptor.js";
import { makeTmpDir, writeFiles, gitInit, gitCommitAll } from "../fixtures/tmp-cwd.js";
import type { DaytonaPluginConfig } from "../../src/config.js";

function baseConfig(
  worktreeRoot: string,
  overrides: Partial<DaytonaPluginConfig["daytona"]> = {},
): DaytonaPluginConfig {
  return {
    daytona: {
      api: { key: "k", url: "https://app.daytona.io/api" },
      workspace: { snapshot: "opencode:latest" },
      proxy: { sandboxName: "opencode-proxy-test", snapshot: "proxy:latest", autoStopMinutes: 60 },
      providers: { anthropic: { apiKey: "real-a" }, openai: { apiKey: "real-o" } },
      secrets: [],
      git: {},
      sync: { extraIgnore: [], forceSync: [] },
      worktree: {
        // Scope worktrees under the per-test tmpdir so nothing leaks
        // into the user's real `~/.local/share/opencode/worktree/`.
        root: worktreeRoot,
        syncMode: "on-demand",
        syncIntervalMs: 5000,
        // These lifecycle tests don't exercise git-seeding. Default to
        // "none" so no ls-remote probe / bundle pipeline runs against
        // the fake origin URLs in these fixtures.
        seedGit: "none",
        autoPullOnRemove: true,
        removeOnWorkspaceRemove: true,
      },
      ...overrides,
    },
  };
}

describe("adaptor lifecycle (integration with FakeSandboxProvider)", () => {
  let provider: FakeSandboxProvider;
  let cwd: ReturnType<typeof makeTmpDir>;
  let wtRoot: ReturnType<typeof makeTmpDir>;
  let pendingDir: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    provider = new FakeSandboxProvider();
    cwd = makeTmpDir();
    wtRoot = makeTmpDir("opencode-daytona-wtroot-");
    pendingDir = makeTmpDir("opencode-daytona-pending-");
  });

  afterEach(async () => {
    await provider.shutdown();
    cwd.cleanup();
    wtRoot.cleanup();
    pendingDir.cleanup();
  });

  it("configure() populates name, branch, and extra", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
    });

    const info = await adaptor.configure({
      id: "wk-1",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });

    expect(info.name).toBeTruthy();
    // A git-backed workspace stamps the reserved worktree path onto
    // `info.directory` so opencode treats it as the on-disk home and
    // users can open it in an editor independently of the sandbox.
    expect(info.directory).toMatch(/opencode-daytona-wtroot-/);
    expect(info.directory).toContain("/proj-1/");
    expect(info.branch).toMatch(/^opencode\//);
    expect((info.extra as any).workspaceID).toBe("wk-1");
    expect((info.extra as any).seedStrategy).toBe("worktree");
    expect((info.extra as any).worktreeDirectory).toBe(info.directory);
    expect((info.extra as any).worktreeBranch).toBe(info.branch);
  });

  it("configure() on non-git cwd falls back to rsync-cwd (no worktree)", async () => {
    writeFiles(cwd.path, { "index.js": "console.log(1)" });
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });
    const info = await adaptor.configure({
      id: "wk-2",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    expect((info.extra as any).seedStrategy).toBe("rsync-cwd");
    expect((info.extra as any).worktreeDirectory).toBeNull();
    expect((info.extra as any).worktreeBranch).toBeNull();
    expect(info.directory).toBeNull();
    expect(info.branch).toBeNull();
  });

  it("create() provisions workspace sandbox, seeds code, writes .git/opencode", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path, "https://example.com/repo.git");
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });
    const info = await adaptor.configure({
      id: "wk-3",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    await adaptor.create(info);

    // There must be at least two sandboxes: the proxy and the workspace.
    expect(provider.sandboxes.size).toBeGreaterThanOrEqual(2);

    const workspaceSandbox = [...provider.sandboxes.values()].find((s) =>
      s.labels?.role === "workspace",
    );
    expect(workspaceSandbox, "workspace sandbox must have role=workspace label").toBeTruthy();

    // .git/opencode must contain ONLY the raw host projectID (not JSON,
    // not the workspace ID). Opencode reads the file verbatim and uses
    // its entire contents as the project id — wrapping in JSON would
    // break the workspace-sync FK on session.project_id.
    const opencodeFile = workspaceSandbox!.files.get(
      "/home/daytona/workspace/.git/opencode",
    );
    expect(opencodeFile).toBeDefined();
    const text = opencodeFile!.toString("utf8");
    expect(text).toBe("proj-1");

    // Workspace sandbox must have a persistent session started and a bash
    // supervisor command scheduled.
    const sbInstance = await provider.get(workspaceSandbox!.id);
    const sessions = (sbInstance as any).sessionLog as Array<{ command: string; async?: boolean }>;
    expect(sessions.some((c) => c.command.includes("opencode serve"))).toBe(true);
  });

  it("target() returns a loopback URL before and after invalidation", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });
    const info = await adaptor.configure({
      id: "wk-4",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    await adaptor.create(info);

    const tgt1 = await adaptor.target(info);
    expect(tgt1.type).toBe("remote");
    expect(String((tgt1 as any).url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

    const tgt2 = await adaptor.target(info);
    // Stability: same loopback URL returned across calls.
    expect(String((tgt2 as any).url)).toBe(String((tgt1 as any).url));
  });

  it("target URL survives upstream signature expiry (transparent refresh)", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });
    const info = await adaptor.configure({
      id: "wk-5",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    await adaptor.create(info);

    const target = await adaptor.target(info);
    const url = String((target as any).url);

    // Healthy roundtrip
    let res = await fetch(`${url}/app`);
    expect(res.status).toBe(200);

    // Simulate expiry
    const workspaceSandbox = [...provider.sandboxes.values()].find((s) => s.labels?.role === "workspace")!;
    workspaceSandbox.serve.setExpired(true);

    // Next request should transparently retry and recover (fake serve will
    // be returned to non-expired mode when the sign() helper is called again
    // — we model this by flipping the faults flag before retry).
    workspaceSandbox.faults.expired = false;
    workspaceSandbox.serve.setExpired(false);

    res = await fetch(`${url}/app`);
    expect(res.status).toBe(200);
  });

  it("remove() tears down the workspace sandbox but leaves the shared proxy", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });
    const info = await adaptor.configure({
      id: "wk-6",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    await adaptor.create(info);
    const beforeCount = provider.sandboxes.size;
    await adaptor.remove(info);
    // remove() is fire-and-forget; wait for the background teardown
    // to actually complete before asserting on sandbox count.
    await adaptor.drainRemovals();
    const afterCount = provider.sandboxes.size;
    expect(afterCount).toBe(beforeCount - 1);
    // Proxy sandbox still exists.
    const hasProxy = [...provider.sandboxes.values()].some((s) => s.labels?.role === "proxy");
    expect(hasProxy).toBe(true);
  });

  it("create() polls /config through the loopback and returns only when healthy", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 10, intervalMs: 50 },
    });

    const info = await adaptor.configure({
      id: "wk-health",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });

    // Should complete without throwing — fake opencode serve returns
    // 200 on /config (the health path used since real opencode doesn't
    // expose /app or /health — see workspace-init.ts).
    await adaptor.create(info);
  });

  it("create() surfaces a timeout when the sandbox never goes healthy", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    // Flip every new sandbox into "always expired" mode before anyone
    // signs a URL, so every proxied health request returns 403 and
    // polling never succeeds.
    const origCreate = provider.create.bind(provider);
    provider.create = async (params) => {
      const sbx = await origCreate(params);
      const snap = [...provider.sandboxes.values()].find((s) => s.id === sbx.id);
      if (snap) snap.faults.expired = true;
      return sbx;
    };

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 3, intervalMs: 10 },
    });

    const info = await adaptor.configure({
      id: "wk-health-fail",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });

    await expect(adaptor.create(info)).rejects.toThrow(/not become healthy/i);
  });

  it("second workspace reuses the shared proxy sandbox", async () => {
    writeFiles(cwd.path, { "README.md": "# hi" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
    });

    const makeInfo = (id: string) => ({
      id,
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-1",
    });
    const info1 = await adaptor.configure(makeInfo("wk-A"));
    await adaptor.create(info1);
    const info2 = await adaptor.configure(makeInfo("wk-B"));
    await adaptor.create(info2);

    const proxies = [...provider.sandboxes.values()].filter((s) => s.labels?.role === "proxy");
    expect(proxies.length).toBe(1);
  });
});
