import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  makeWorktreeInfo,
  createWorktree,
  overlayDirty,
  removeWorktree,
  defaultWorktreeRoot,
} from "../../src/sync/worktree.js";
import { makeTmpDir, gitInit, gitCommitAll, writeFiles } from "../fixtures/tmp-cwd.js";

function run(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
}

describe("sync/worktree", () => {
  let cwd: ReturnType<typeof makeTmpDir>;
  let wtRoot: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    cwd = makeTmpDir("opencode-daytona-wt-cwd-");
    wtRoot = makeTmpDir("opencode-daytona-wt-root-");
    writeFiles(cwd.path, { "README.md": "# initial", "src/app.ts": "export const a = 1;" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);
  });

  afterEach(() => {
    cwd.cleanup();
    wtRoot.cleanup();
  });

  it("makeWorktreeInfo produces an opencode/<slug> branch and a path under <root>/<projectID>", () => {
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "proj-xyz",
      rootOverride: wtRoot.path,
    });
    expect(info.name).toBeTruthy();
    expect(info.branch).toBe(`opencode/${info.name}`);
    expect(info.directory).toBe(join(wtRoot.path, "proj-xyz", info.name));
  });

  it("makeWorktreeInfo throws on a non-git cwd", () => {
    const notGit = makeTmpDir("opencode-daytona-wt-nogit-");
    try {
      expect(() =>
        makeWorktreeInfo({
          cwd: notGit.path,
          projectID: "p",
          rootOverride: wtRoot.path,
        }),
      ).toThrow(/not a git/i);
    } finally {
      notGit.cleanup();
    }
  });

  it("defaultWorktreeRoot mirrors opencode's Global.Path.data layout on all platforms", () => {
    const savedOpencode = process.env.OPENCODE_DATA_DIR;
    const savedXdg = process.env.XDG_DATA_HOME;
    try {
      delete process.env.OPENCODE_DATA_DIR;
      delete process.env.XDG_DATA_HOME;
      const root = defaultWorktreeRoot();
      // Must end in `.local/share/opencode/worktree` on ALL platforms —
      // opencode uses XDG-style paths even on macOS, so shipping our
      // worktrees into ~/Library/Application Support would put them in
      // a place the user (and opencode) doesn't look.
      expect(root).toMatch(/\.local\/share\/opencode\/worktree$/);
    } finally {
      if (savedOpencode) process.env.OPENCODE_DATA_DIR = savedOpencode;
      if (savedXdg) process.env.XDG_DATA_HOME = savedXdg;
    }
  });

  it("defaultWorktreeRoot honors OPENCODE_DATA_DIR when set", () => {
    const saved = process.env.OPENCODE_DATA_DIR;
    try {
      process.env.OPENCODE_DATA_DIR = "/tmp/custom-oc";
      expect(defaultWorktreeRoot()).toBe("/tmp/custom-oc/worktree");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_DATA_DIR;
      else process.env.OPENCODE_DATA_DIR = saved;
    }
  });

  it("defaultWorktreeRoot honors XDG_DATA_HOME when OPENCODE_DATA_DIR is unset", () => {
    const savedOc = process.env.OPENCODE_DATA_DIR;
    const savedXdg = process.env.XDG_DATA_HOME;
    try {
      delete process.env.OPENCODE_DATA_DIR;
      process.env.XDG_DATA_HOME = "/tmp/xdg";
      expect(defaultWorktreeRoot()).toBe("/tmp/xdg/opencode/worktree");
    } finally {
      if (savedOc) process.env.OPENCODE_DATA_DIR = savedOc;
      if (savedXdg) process.env.XDG_DATA_HOME = savedXdg;
      else delete process.env.XDG_DATA_HOME;
    }
  });

  it("createWorktree materializes a fresh branch at HEAD and populates the working tree", () => {
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, info);

    // Files are checked out.
    expect(readFileSync(join(info.directory, "README.md"), "utf8")).toBe("# initial");
    // Branch was created and we're on it in the new worktree.
    expect(run(info.directory, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(info.branch);
    // Worktree shows up in `git worktree list`.
    const list = run(cwd.path, ["worktree", "list", "--porcelain"]);
    expect(list).toContain(info.directory);
  });

  it("overlayDirty copies uncommitted + untracked files into the worktree", () => {
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, info);

    // Dirty: modify a tracked file; add a new untracked file.
    writeFileSync(join(cwd.path, "src/app.ts"), "export const a = 2;");
    writeFileSync(join(cwd.path, "new-file.txt"), "hello");

    overlayDirty({
      cwd: cwd.path,
      directory: info.directory,
      files: ["src/app.ts", "new-file.txt"],
    });

    expect(readFileSync(join(info.directory, "src/app.ts"), "utf8")).toBe(
      "export const a = 2;",
    );
    expect(readFileSync(join(info.directory, "new-file.txt"), "utf8")).toBe("hello");
  });

  it("overlayDirty is resilient to files that vanished mid-enumeration", () => {
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, info);
    // File doesn't exist: overlay must not throw.
    const copied = overlayDirty({
      cwd: cwd.path,
      directory: info.directory,
      files: ["never-existed.txt"],
    });
    expect(copied).toEqual([]);
  });

  it("removeWorktree prunes the worktree entry, deletes the branch, and removes the dir", () => {
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, info);
    expect(existsSync(info.directory)).toBe(true);

    removeWorktree(cwd.path, info);

    expect(existsSync(info.directory)).toBe(false);
    const list = run(cwd.path, ["worktree", "list", "--porcelain"]);
    expect(list).not.toContain(info.directory);
    // Branch gone.
    let branchThere = true;
    try {
      run(cwd.path, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${info.branch}`,
      ]);
    } catch {
      branchThere = false;
    }
    expect(branchThere).toBe(false);
  });

  it("makeWorktreeInfo avoids name collisions when the base name is taken", () => {
    const a = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      name: "shared",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, a);
    try {
      // Asking for the same name again must produce a different one.
      const b = makeWorktreeInfo({
        cwd: cwd.path,
        projectID: "p",
        name: "shared",
        rootOverride: wtRoot.path,
      });
      expect(b.name).not.toBe(a.name);
      expect(b.branch).not.toBe(a.branch);
      expect(b.directory).not.toBe(a.directory);
    } finally {
      removeWorktree(cwd.path, a);
    }
  });
});
