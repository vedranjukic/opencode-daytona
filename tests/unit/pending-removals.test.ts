import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PendingRemovalsStore,
  defaultPendingRemovalsBase,
  type PendingRemoval,
} from "../../src/pending-removals.js";
import { makeTmpDir } from "../fixtures/tmp-cwd.js";

function entry(overrides: Partial<PendingRemoval> = {}): PendingRemoval {
  return {
    workspaceId: "wk-1",
    sandboxId: "sbx-1",
    worktreeDirectory: "/tmp/wt",
    worktreeBranch: "opencode/a",
    cwd: "/tmp/repo",
    removeWorktree: false,
    kickedAt: 1_700_000_000_000,
    schema: 1,
    ...overrides,
  };
}

describe("PendingRemovalsStore", () => {
  let base: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    base = makeTmpDir("opencode-daytona-pr-store-");
  });
  afterEach(() => base.cleanup());

  it("record + list round-trips a single entry", () => {
    const store = new PendingRemovalsStore(base.path);
    store.record(entry());
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(entry());
  });

  it("forget removes the entry; subsequent forget is a no-op", () => {
    const store = new PendingRemovalsStore(base.path);
    store.record(entry({ workspaceId: "wk-forget" }));
    store.forget("wk-forget");
    expect(store.list()).toHaveLength(0);
    // Idempotent.
    store.forget("wk-forget");
    expect(store.list()).toHaveLength(0);
  });

  it("records are one-file-per-workspace-id (concurrent writers can't collide)", () => {
    const store = new PendingRemovalsStore(base.path);
    store.record(entry({ workspaceId: "wk-a", sandboxId: "sbx-a" }));
    store.record(entry({ workspaceId: "wk-b", sandboxId: "sbx-b" }));
    expect(existsSync(store.pathFor("wk-a"))).toBe(true);
    expect(existsSync(store.pathFor("wk-b"))).toBe(true);
    const listed = store.list();
    expect(listed.map((e) => e.workspaceId).sort()).toEqual(["wk-a", "wk-b"]);
  });

  it("re-recording the same workspace id overwrites atomically (tmp+rename)", () => {
    const store = new PendingRemovalsStore(base.path);
    store.record(entry({ kickedAt: 1000 }));
    store.record(entry({ kickedAt: 2000 }));
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].kickedAt).toBe(2000);
  });

  it("list skips malformed entries without throwing", () => {
    const store = new PendingRemovalsStore(base.path);
    store.record(entry({ workspaceId: "wk-ok" }));
    // Drop a garbage file alongside the valid entry.
    writeFileSync(join(store.directory, "wk-bad.json"), "{ not json");
    // And a valid-JSON-but-wrong-shape file.
    writeFileSync(
      join(store.directory, "wk-wrong.json"),
      JSON.stringify({ not: "a pending removal" }),
    );
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].workspaceId).toBe("wk-ok");
  });

  it("list on missing directory returns [] (first-ever startup path)", () => {
    const empty = makeTmpDir("opencode-daytona-pr-empty-");
    try {
      // Point at a nested path that does NOT exist.
      const store = new PendingRemovalsStore(join(empty.path, "never-created"));
      expect(store.list()).toEqual([]);
    } finally {
      empty.cleanup();
    }
  });

  it("pathFor sanitizes workspace ids so they can't escape the store directory", () => {
    const store = new PendingRemovalsStore(base.path);
    const p = store.pathFor("wk/../escape");
    // Path separators are replaced so the filename stays a single
    // flat leaf — it can't traverse out of store.directory.
    expect(p.startsWith(store.directory + "/")).toBe(true);
    // No separator characters survived to form a sub-path.
    const leaf = p.slice(store.directory.length + 1);
    expect(leaf).not.toContain("/");
    expect(leaf).not.toContain("\\");
  });
});

describe("defaultPendingRemovalsBase", () => {
  it("follows opencode's XDG-style layout", () => {
    const saved = {
      oc: process.env.OPENCODE_DATA_DIR,
      xdg: process.env.XDG_DATA_HOME,
    };
    try {
      delete process.env.OPENCODE_DATA_DIR;
      delete process.env.XDG_DATA_HOME;
      expect(defaultPendingRemovalsBase()).toMatch(
        /\.local\/share\/opencode\/opencode-daytona$/,
      );
    } finally {
      if (saved.oc) process.env.OPENCODE_DATA_DIR = saved.oc;
      if (saved.xdg) process.env.XDG_DATA_HOME = saved.xdg;
    }
  });

  it("honors OPENCODE_DATA_DIR", () => {
    const saved = process.env.OPENCODE_DATA_DIR;
    try {
      process.env.OPENCODE_DATA_DIR = "/tmp/custom";
      expect(defaultPendingRemovalsBase()).toBe("/tmp/custom/opencode-daytona");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_DATA_DIR;
      else process.env.OPENCODE_DATA_DIR = saved;
    }
  });
});
