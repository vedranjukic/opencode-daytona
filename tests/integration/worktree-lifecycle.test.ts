import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { createDaytonaAdaptor } from "../../src/adaptor.js";
import { makeTmpDir, writeFiles, gitInit, gitCommitAll } from "../fixtures/tmp-cwd.js";
import type { DaytonaPluginConfig } from "../../src/config.js";
import { PendingRemovalsStore } from "../../src/pending-removals.js";

type SyncMode = "on-demand" | "continuous";

function baseConfig(
  worktreeRoot: string,
  overrides: Partial<DaytonaPluginConfig["daytona"]["worktree"]> = {},
  workspaceOverrides: Partial<DaytonaPluginConfig["daytona"]["workspace"]> = {},
): DaytonaPluginConfig {
  return {
    daytona: {
      api: { key: "k", url: "https://app.daytona.io/api" },
      workspace: {
        snapshot: "opencode:latest",
        autoStopMinutes: 60,
        autoArchiveMinutes: 0,
        ...workspaceOverrides,
      },
      proxy: { sandboxName: "opencode-proxy-test", snapshot: "proxy:latest", autoStopMinutes: 60 },
      providers: { anthropic: { apiKey: "real-a" } },
      secrets: [],
      git: {},
      sync: { extraIgnore: [], forceSync: [] },
      worktree: {
        root: worktreeRoot,
        syncMode: "on-demand" as SyncMode,
        syncIntervalMs: 5000,
        // Tests default to "none" so the seed-git machinery stays out
        // of the way of the worktree + driver assertions; specific
        // tests can override to exercise the clone/bundle paths.
        seedGit: "none" as const,
        autoPullOnRemove: true,
        removeOnWorkspaceRemove: true,
        ...overrides,
      },
    },
  };
}

describe("adaptor worktree + pull-driver wiring", () => {
  let provider: FakeSandboxProvider;
  let cwd: ReturnType<typeof makeTmpDir>;
  let wtRoot: ReturnType<typeof makeTmpDir>;
  let pendingDir: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    provider = new FakeSandboxProvider();
    cwd = makeTmpDir("opencode-daytona-cwd-");
    wtRoot = makeTmpDir("opencode-daytona-wtroot-");
    // Per-test pending-removals dir so state files never leak into
    // the user's real ~/.local/share/opencode/opencode-daytona/.
    pendingDir = makeTmpDir("opencode-daytona-pending-");
    writeFiles(cwd.path, { "README.md": "# init", "src/app.ts": "export const a = 1;" });
    gitInit(cwd.path, "https://example.com/repo.git");
    gitCommitAll(cwd.path);
  });

  afterEach(async () => {
    await provider.shutdown();
    cwd.cleanup();
    wtRoot.cleanup();
    pendingDir.cleanup();
  });

  it("create() materializes the local worktree and overlays dirty files from cwd", async () => {
    writeFileSync(join(cwd.path, "src/app.ts"), "export const a = 2;"); // dirty
    writeFileSync(join(cwd.path, "new-untracked.txt"), "fresh"); // untracked

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });

    const info = await adaptor.configure({
      id: "wk-wt",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-A",
    });

    expect(info.directory).toMatch(/\/proj-A\//);
    expect(info.branch).toMatch(/^opencode\//);

    await adaptor.create(info);

    // Worktree dir should exist with the overlaid dirty + untracked files.
    expect(existsSync(info.directory as string)).toBe(true);
    expect(readFileSync(join(info.directory as string, "src/app.ts"), "utf8")).toBe(
      "export const a = 2;",
    );
    expect(
      readFileSync(join(info.directory as string, "new-untracked.txt"), "utf8"),
    ).toBe("fresh");

    await adaptor.remove(info);
    await adaptor.drainRemovals();
    // `removeOnWorkspaceRemove: true` tears the worktree down.
    expect(existsSync(info.directory as string)).toBe(false);
  });

  it("pullFromSandbox triggers the per-workspace driver in on-demand mode", async () => {
    const pull = vi.fn().mockResolvedValue(undefined);
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, { syncMode: "on-demand" }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull,
    });

    const info = await adaptor.configure({
      id: "wk-od",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-B",
    });
    await adaptor.create(info);

    // Nothing should have ticked on its own.
    expect(pull).not.toHaveBeenCalled();

    await adaptor.pullFromSandbox(info);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(pull.mock.calls[0][0].worktreeDirectory).toBe(info.directory);

    await adaptor.remove(info);
  });

  it("continuous mode ticks the driver on the interval and stops cleanly on remove()", async () => {
    vi.useFakeTimers();
    const pull = vi.fn().mockResolvedValue(undefined);

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {
        syncMode: "continuous",
        syncIntervalMs: 1500,
      }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull,
    });

    const info = await adaptor.configure({
      id: "wk-cont",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-C",
    });
    await adaptor.create(info);

    // Simulate time.
    await vi.advanceTimersByTimeAsync(1500);
    expect(pull).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(pull).toHaveBeenCalledTimes(3);

    // remove() runs autoPullOnRemove (one more call) and then stops.
    await adaptor.remove(info);
    await adaptor.drainRemovals();
    const countAfterRemove = pull.mock.calls.length;

    // No further ticks after stop.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pull).toHaveBeenCalledTimes(countAfterRemove);

    vi.useRealTimers();
  });

  it("autoPullOnRemove: true triggers a final pull before sandbox deletion", async () => {
    const pull = vi.fn().mockResolvedValue(undefined);
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {
        syncMode: "on-demand",
        autoPullOnRemove: true,
      }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull,
    });

    const info = await adaptor.configure({
      id: "wk-final",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-D",
    });
    await adaptor.create(info);
    expect(pull).toHaveBeenCalledTimes(0);

    await adaptor.remove(info);
    await adaptor.drainRemovals();
    expect(pull).toHaveBeenCalledTimes(1);
  });

  it("autoPullOnRemove: false skips the final pull", async () => {
    const pull = vi.fn().mockResolvedValue(undefined);
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {
        syncMode: "on-demand",
        autoPullOnRemove: false,
      }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull,
    });

    const info = await adaptor.configure({
      id: "wk-no-final",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-E",
    });
    await adaptor.create(info);
    await adaptor.remove(info);
    await adaptor.drainRemovals();
    expect(pull).not.toHaveBeenCalled();
  });

  it("removeOnWorkspaceRemove: false keeps the worktree after remove()", async () => {
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, { removeOnWorkspaceRemove: false }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });

    const info = await adaptor.configure({
      id: "wk-keep",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-F",
    });
    await adaptor.create(info);
    const dir = info.directory as string;

    await adaptor.remove(info);
    await adaptor.drainRemovals();
    expect(existsSync(dir)).toBe(true);
    // Branch was also retained — user can `git merge` from it.
    const branches = execFileSync("git", ["branch", "--list", info.branch as string], {
      cwd: cwd.path,
    }).toString();
    expect(branches).toContain(info.branch as string);

    // Tidy up (the config says keep; we don't want the test to leak).
    execFileSync("git", ["worktree", "remove", "--force", dir], { cwd: cwd.path });
    execFileSync("git", ["branch", "-D", info.branch as string], { cwd: cwd.path });
  });

  it("seedGit='bundle' runs the bundle pipeline via the adaptor (regression for sandbox .git)", async () => {
    const adaptor = createDaytonaAdaptor({
      // `bundle` mode: the adaptor should upload a seed bundle and run
      // the unbundle script in the sandbox. Probe is skipped entirely.
      config: baseConfig(wtRoot.path, { seedGit: "bundle" }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });

    const info = await adaptor.configure({
      id: "wk-bundle",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-bundle",
    });
    await adaptor.create(info);

    // Workspace sandbox — find it by role.
    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    );
    expect(sb).toBeTruthy();
    // Clone was NOT called (bundle mode skips it).
    expect(sb!.cloneLog).toEqual([]);
    // Bundle file was uploaded.
    expect(sb!.files.has("/tmp/opencode-daytona-seed.bundle")).toBe(true);
    // Unbundle script ran.
    expect(
      sb!.execLog.some(
        (s) => s.includes("bundle unbundle") && s.includes("symbolic-ref"),
      ),
    ).toBe(true);

    await adaptor.remove(info);
  });

  it("seedGit='auto' with matching origin picks clone via sandbox.git.clone", async () => {
    // Set up a bare origin locally and a cwd that tracks it so the
    // host-side ls-remote probe returns a sha matching cwd HEAD.
    const bare = makeTmpDir("opencode-daytona-bare-adaptor-");
    try {
      execFileSync("git", ["init", "-q", "--bare"], { cwd: bare.path });
      execFileSync("git", ["remote", "set-url", "origin", bare.path], {
        cwd: cwd.path,
      });
      execFileSync("git", ["push", "-q", "-u", "origin", "HEAD"], {
        cwd: cwd.path,
      });

      const adaptor = createDaytonaAdaptor({
        config: baseConfig(wtRoot.path, { seedGit: "auto" }),
        provider,
      pendingRemovalsDir: pendingDir.path,
        cwd: cwd.path,
        seedTransport: "sdk",
        skipLocalProxy: true,
        healthPoll: { maxAttempts: 0 },
        pullImpl: async () => {},
      });

      const info = await adaptor.configure({
        id: "wk-clone",
        type: "daytona",
        name: "",
        branch: null,
        directory: null,
        extra: null,
        projectID: "proj-clone",
      });
      await adaptor.create(info);

      const sb = [...provider.sandboxes.values()].find(
        (s) => s.labels?.role === "workspace",
      );
      expect(sb).toBeTruthy();
      expect(sb!.cloneLog).toHaveLength(1);
      expect(sb!.cloneLog[0].url).toBe(bare.path);
      // Bundle was not uploaded.
      expect(sb!.files.has("/tmp/opencode-daytona-seed.bundle")).toBe(false);

      await adaptor.remove(info);
    } finally {
      bare.cleanup();
    }
  });

  it("threads config.workspace.autoStopMinutes + autoArchiveMinutes through to provider.create", async () => {
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(
        wtRoot.path,
        {},
        // Non-default values so we can distinguish from fallbacks.
        { autoStopMinutes: 240, autoArchiveMinutes: 4320 }, // 4h idle, archive at 3d
      ),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });
    const info = await adaptor.configure({
      id: "wk-autostop",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-auto",
    });
    await adaptor.create(info);

    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    );
    expect(sb).toBeTruthy();
    expect(sb!.createParams.autoStopInterval).toBe(240);
    expect(sb!.createParams.autoArchiveInterval).toBe(4320);

    await adaptor.remove(info);
  });

  it("autoStopMinutes: 0 disables auto-stop on the workspace sandbox", async () => {
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {}, { autoStopMinutes: 0 }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });
    const info = await adaptor.configure({
      id: "wk-noauto",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-na",
    });
    await adaptor.create(info);
    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    );
    expect(sb!.createParams.autoStopInterval).toBe(0);
    await adaptor.remove(info);
  });

  it("remove() writes a pending-removal state file and clears it on success", async () => {
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });
    const info = await adaptor.configure({
      id: "wk-state",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-state",
    });
    await adaptor.create(info);

    const store = new PendingRemovalsStore(pendingDir.path);
    expect(store.list()).toEqual([]);

    await adaptor.remove(info);
    // State file exists before the background teardown finishes.
    const duringTeardown = store.list();
    expect(duringTeardown).toHaveLength(1);
    expect(duringTeardown[0].workspaceId).toBe("wk-state");
    expect(duringTeardown[0].sandboxId).toBeTruthy();

    await adaptor.drainRemovals();
    // Successful teardown clears the state file.
    expect(store.list()).toEqual([]);
  });

  it("pending-removal state file is retained if the background sandbox.delete fails", async () => {
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });
    const info = await adaptor.configure({
      id: "wk-fail",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-fail",
    });
    await adaptor.create(info);

    // Break the FakeSandbox.delete via serve.close so teardown's
    // `sbx.delete()` rejects AND the sandbox survives the attempt.
    const sbx = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    )!;
    const origClose = sbx.serve.close;
    sbx.serve.close = async () => {
      throw new Error("simulated teardown failure");
    };

    try {
      await adaptor.remove(info);
      await adaptor.drainRemovals();

      // State file survives — next startup will retry.
      const store = new PendingRemovalsStore(pendingDir.path);
      const remaining = store.list();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].workspaceId).toBe("wk-fail");
      // The sandbox itself should still be in the provider map —
      // since close() threw, FakeSandbox.delete never got to
      // `sandboxes.delete(id)`.
      expect(provider.sandboxes.has(sbx.id)).toBe(true);
    } finally {
      // Restore close so afterEach's provider.shutdown() works.
      sbx.serve.close = origClose;
    }
  });

  it("plugin startup resumes orphan removals recorded by a previous run", async () => {
    // Pre-seed the state file as if a previous opencode session
    // had crashed mid-teardown.
    const sandbox = await provider.create({
      snapshot: "synth",
      labels: {
        role: "workspace",
        "workspace.id": "wk-orphan",
        "managed-by": "opencode-daytona",
      },
    });
    const store = new PendingRemovalsStore(pendingDir.path);
    store.record({
      workspaceId: "wk-orphan",
      sandboxId: sandbox.id,
      worktreeDirectory: null,
      worktreeBranch: null,
      cwd: null,
      removeWorktree: false,
      kickedAt: Date.now() - 60_000,
      schema: 1,
    });
    expect(store.list()).toHaveLength(1);
    expect(provider.sandboxes.has(sandbox.id)).toBe(true);

    // Instantiate a fresh adaptor — its startup should discover
    // the orphan and resume the deletion in the background.
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });

    // Wait up to 2s for the background resume to settle.
    for (let i = 0; i < 20; i++) {
      if (!provider.sandboxes.has(sandbox.id)) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    expect(provider.sandboxes.has(sandbox.id)).toBe(false);
    expect(store.list()).toEqual([]);

    await adaptor.dispose();
  });

  it("resume path tolerates sandbox ids that are already gone (idempotent)", async () => {
    const store = new PendingRemovalsStore(pendingDir.path);
    store.record({
      workspaceId: "wk-already-gone",
      sandboxId: "sbx-does-not-exist",
      worktreeDirectory: null,
      worktreeBranch: null,
      cwd: null,
      removeWorktree: false,
      kickedAt: Date.now(),
      schema: 1,
    });

    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {},
    });

    // Wait for resume to complete.
    for (let i = 0; i < 20; i++) {
      if (store.list().length === 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Even when the sandbox was already deleted, the resume path
    // must still clear the state file (treating 404 as success).
    expect(store.list()).toEqual([]);
    await adaptor.dispose();
  });

  it("remove() returns immediately; actual teardown runs in the background", async () => {
    // Whole point of the fire-and-forget design: opencode's TUI gets
    // an ack within tens of milliseconds even if sandbox teardown
    // takes minutes. We prove this by giving the pull step a 2s
    // delay — remove() itself should still complete in << 2s.
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {
        syncMode: "continuous",
        autoPullOnRemove: true,
      }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {
        await new Promise((r) => setTimeout(r, 2000));
      },
    });
    const info = await adaptor.configure({
      id: "wk-async",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-async",
    });
    await adaptor.create(info);

    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    )!;
    expect(provider.sandboxes.has(sb.id)).toBe(true);

    const t0 = Date.now();
    await adaptor.remove(info);
    const tRemoveReturned = Date.now() - t0;

    // remove() itself returns fast regardless of the teardown delay.
    expect(tRemoveReturned).toBeLessThan(500);
    // ... and at this moment the sandbox is still alive (teardown
    // is still running in the background).
    expect(provider.sandboxes.has(sb.id)).toBe(true);

    // Drain to let the background work finish.
    await adaptor.drainRemovals();
    expect(provider.sandboxes.has(sb.id)).toBe(false);
  });

  it("concurrent remove() calls for the same workspace are deduped (TUI retry spam protection)", async () => {
    // Opencode's TUI fires multiple DELETE requests if the first one
    // seems slow. Without dedup, each would do its own pull + stop +
    // sandbox.delete(), multiplying the teardown cost. First call
    // wins; the rest await its promise and return the same result.
    let deletions = 0;
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: async () => {
        /* fast no-op */
      },
    });
    const info = await adaptor.configure({
      id: "wk-dedup",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-dedup",
    });
    await adaptor.create(info);

    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    )!;
    const origDelete = sb.serve.close.bind(sb.serve);
    // Count how many times sandbox.delete reaches through to the
    // underlying provider. Replacing serve.close is a proxy for
    // "this sandbox was deleted" in the fake provider.
    sb.serve.close = async () => {
      deletions++;
      await origDelete();
    };

    // Fire 5 concurrent removes, same workspace id. All return
    // immediately (fire-and-forget) — then drain.
    await Promise.all([
      adaptor.remove(info),
      adaptor.remove(info),
      adaptor.remove(info),
      adaptor.remove(info),
      adaptor.remove(info),
    ]);
    await adaptor.drainRemovals();

    // Should have torn the underlying sandbox down exactly once.
    expect(deletions).toBe(1);
  });

  it("final pull during remove() is capped so a stuck rsync can't stall sandbox deletion", async () => {
    // Simulate a hanging pull: never resolve. Without the
    // FINAL_PULL_TIMEOUT_MS cap, remove() would block on it forever.
    // With the cap, remove() proceeds within ~10s and still deletes
    // the sandbox.
    let pullResolve: (() => void) | null = null;
    const pullPromise = new Promise<void>((r) => {
      pullResolve = r;
    });
    const adaptor = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, {
        syncMode: "continuous",
        autoPullOnRemove: true,
      }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: () => pullPromise,
    });
    const info = await adaptor.configure({
      id: "wk-stuck",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-stuck",
    });
    await adaptor.create(info);

    const sb = [...provider.sandboxes.values()].find(
      (s) => s.labels?.role === "workspace",
    )!;
    expect(provider.sandboxes.has(sb.id)).toBe(true);

    // Give the continuous driver a chance to start one (hanging)
    // tick so the final pull actually finds something in-flight.
    await new Promise((r) => setTimeout(r, 20));

    const removeStart = Date.now();
    // remove() returns immediately; the background teardown is what
    // has to finish within the budget. Use a fake timer to
    // fast-forward past the 10s budget without wall-clock wait.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await adaptor.remove(info);
    await vi.advanceTimersByTimeAsync(12_000);
    await adaptor.drainRemovals();
    vi.useRealTimers();

    // Sandbox must have been deleted despite the stuck pull.
    expect(provider.sandboxes.has(sb.id)).toBe(false);
    // And it must have happened within a reasonable window (fake
    // timers make real wall-clock small; assert the real elapsed is
    // well under rsync's 60s default).
    expect(Date.now() - removeStart).toBeLessThan(30_000);

    // Release the hanging pull so nothing leaks.
    pullResolve?.();
  });

  it("target() rehydrates the pull driver after an opencode restart (in-memory map would be empty otherwise)", async () => {
    // Adaptor #1: simulates opencode's first run. Creates a workspace,
    // a driver gets attached, continuous pull fires.
    const pull1 = vi.fn().mockResolvedValue(undefined);
    const adaptor1 = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, { syncMode: "continuous", syncIntervalMs: 1000 }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull1,
    });
    const info = await adaptor1.configure({
      id: "wk-rehydrate",
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-rh",
    });
    await adaptor1.create(info);

    // `dispose()` mimics opencode quitting — it stops the drivers but
    // leaves the Daytona sandbox alive (we don't call remove()).
    await adaptor1.dispose();

    // Adaptor #2: fresh opencode process. The drivers map is empty;
    // workspace metadata + sandbox still exist.
    const pull2 = vi.fn().mockResolvedValue(undefined);
    const adaptor2 = createDaytonaAdaptor({
      config: baseConfig(wtRoot.path, { syncMode: "continuous", syncIntervalMs: 1000 }),
      provider,
      pendingRemovalsDir: pendingDir.path,
      cwd: cwd.path,
      seedTransport: "sdk",
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
      pullImpl: pull2,
    });

    // Simulate opencode calling target() after restart. Uses the
    // persisted WorkspaceInfo (complete with `extra`).
    const tgt = await adaptor2.target(info);
    expect(tgt.type).toBe("remote");

    // Rehydration is fire-and-forget, so wait for it to settle. The
    // adaptor's `pullFromSandbox` hook coalesces with any in-flight
    // driver work; calling it after a short wait guarantees the
    // driver is attached (the only reason pullFromSandbox would call
    // pull2 is if a driver exists).
    await new Promise((r) => setTimeout(r, 50));
    await adaptor2.pullFromSandbox(info);
    expect(pull2).toHaveBeenCalled();

    await adaptor2.remove(info);
    await adaptor2.dispose();
  });

  it("target() rehydration is a no-op for non-worktree workspaces (rsync-cwd)", async () => {
    // Non-git cwd: no worktree, no driver, no sandbox-state probing
    // on the restart path (avoids surprise side effects).
    const rsyncCwd = makeTmpDir("opencode-daytona-rehydrate-rsync-");
    try {
      writeFiles(rsyncCwd.path, { "index.js": "1" });
      const adaptor1 = createDaytonaAdaptor({
        config: baseConfig(wtRoot.path, { syncMode: "continuous" }),
        provider,
      pendingRemovalsDir: pendingDir.path,
        cwd: rsyncCwd.path,
        seedTransport: "sdk",
        skipLocalProxy: true,
        healthPoll: { maxAttempts: 0 },
        pullImpl: async () => {},
      });
      const info = await adaptor1.configure({
        id: "wk-nongit",
        type: "daytona",
        name: "",
        branch: null,
        directory: null,
        extra: null,
        projectID: "proj-nongit",
      });
      await adaptor1.create(info);
      await adaptor1.dispose();

      const pull2 = vi.fn().mockResolvedValue(undefined);
      const adaptor2 = createDaytonaAdaptor({
        config: baseConfig(wtRoot.path, { syncMode: "continuous" }),
        provider,
      pendingRemovalsDir: pendingDir.path,
        cwd: rsyncCwd.path,
        seedTransport: "sdk",
        skipLocalProxy: true,
        healthPoll: { maxAttempts: 0 },
        pullImpl: pull2,
      });
      await adaptor2.target(info);
      await new Promise((r) => setTimeout(r, 50));
      // Non-worktree workspaces never attach a driver — rehydration
      // must be a no-op.
      await adaptor2.pullFromSandbox(info);
      expect(pull2).not.toHaveBeenCalled();
      await adaptor2.remove(info);
      await adaptor2.dispose();
    } finally {
      rsyncCwd.cleanup();
    }
  });

  it("pullFromSandbox on a non-git cwd is a safe no-op (no driver was attached)", async () => {
    const rsyncCwd = makeTmpDir("opencode-daytona-rsync-cwd-");
    try {
      writeFiles(rsyncCwd.path, { "index.js": "1" });
      const pull = vi.fn().mockResolvedValue(undefined);
      const adaptor = createDaytonaAdaptor({
        config: baseConfig(wtRoot.path),
        provider,
      pendingRemovalsDir: pendingDir.path,
        cwd: rsyncCwd.path,
        seedTransport: "sdk",
        skipLocalProxy: true,
        healthPoll: { maxAttempts: 0 },
        pullImpl: pull,
      });

      const info = await adaptor.configure({
        id: "wk-rsync",
        type: "daytona",
        name: "",
        branch: null,
        directory: null,
        extra: null,
        projectID: "proj-NG",
      });
      await adaptor.create(info);

      // Non-git cwd — no driver should exist, so pullFromSandbox is a
      // no-op and never calls our pull stub.
      await adaptor.pullFromSandbox(info);
      expect(pull).not.toHaveBeenCalled();

      await adaptor.remove(info);
    } finally {
      rsyncCwd.cleanup();
    }
  });
});
