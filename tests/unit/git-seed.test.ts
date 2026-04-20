import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { makeTmpDir, writeFiles, gitInit, gitCommitAll } from "../fixtures/tmp-cwd.js";
import {
  seedSandboxGit,
  buildPostCloneScript,
  buildUnbundleScript,
} from "../../src/sync/git-seed.js";
import {
  createWorktree,
  makeWorktreeInfo,
} from "../../src/sync/worktree.js";
import {
  getDeletedFromHead,
  getHeadSha,
  lsRemoteSha,
} from "../../src/sync/git-sync.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
}

/**
 * Bootstraps a host `cwd` (a normal git repo with one commit) plus a
 * secondary *bare* repo that serves as origin, with the current branch
 * already pushed. After `headOnOriginEquals = false`, the bare repo
 * retains the push while cwd advances locally — simulating local
 * commits that aren't on origin yet.
 */
function makeHostAndOrigin(opts: { headOnOriginEquals?: boolean } = {}) {
  const cwd = makeTmpDir("opencode-daytona-gs-cwd-");
  const bare = makeTmpDir("opencode-daytona-gs-bare-");

  // Bare origin repo.
  execFileSync("git", ["init", "-q", "--bare"], { cwd: bare.path });

  // Host checkout — one commit, branch `main`, push to origin.
  writeFiles(cwd.path, { "README.md": "# init" });
  gitInit(cwd.path, bare.path);
  gitCommitAll(cwd.path, "init");
  execFileSync("git", ["checkout", "-q", "-B", "main"], { cwd: cwd.path });
  execFileSync("git", ["push", "-q", "-u", "origin", "main"], {
    cwd: cwd.path,
  });

  if (opts.headOnOriginEquals === false) {
    // Advance the host beyond origin to simulate an unpushed commit.
    writeFiles(cwd.path, { "local-only.txt": "not pushed" });
    gitCommitAll(cwd.path, "local-only");
  }

  return {
    cwd,
    bare,
    cleanup() {
      cwd.cleanup();
      bare.cleanup();
    },
  };
}

describe("sync/git-seed · probe helpers (lsRemoteSha + getHeadSha)", () => {
  it("returns matching shas when origin is up to date", async () => {
    const { cwd, bare, cleanup } = makeHostAndOrigin();
    try {
      const local = getHeadSha(cwd.path);
      const remote = await lsRemoteSha(cwd.path, "origin", "main");
      expect(local).toBeTruthy();
      expect(remote).toBe(local);
      // bare was only used to seed the remote — keep it alive via reference.
      expect(bare.path).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("returns mismatching shas when the host is ahead of origin", async () => {
    const { cwd, cleanup } = makeHostAndOrigin({ headOnOriginEquals: false });
    try {
      const local = getHeadSha(cwd.path);
      const remote = await lsRemoteSha(cwd.path, "origin", "main");
      expect(local).not.toBe(remote);
    } finally {
      cleanup();
    }
  });

  it("returns null when origin can't be resolved", async () => {
    const cwd = makeTmpDir("opencode-daytona-gs-noorigin-");
    try {
      gitInit(cwd.path);
      writeFiles(cwd.path, { "f.txt": "" });
      gitCommitAll(cwd.path);
      const remote = await lsRemoteSha(
        cwd.path,
        "/definitely/not/a/real/remote",
        "main",
        { timeoutMs: 1500 },
      );
      expect(remote).toBeNull();
    } finally {
      cwd.cleanup();
    }
  });
});

describe("sync/git-sync · getDeletedFromHead", () => {
  it("picks up deletions from the worktree and rename 'old' sides", () => {
    const cwd = makeTmpDir("opencode-daytona-gs-del-");
    try {
      writeFiles(cwd.path, { "keep.txt": "k", "gone.txt": "g", "old.txt": "o" });
      gitInit(cwd.path);
      gitCommitAll(cwd.path);

      // Delete one file outright.
      rmSync(join(cwd.path, "gone.txt"));
      // Rename another by `git mv`.
      execFileSync("git", ["mv", "old.txt", "new.txt"], { cwd: cwd.path });

      const deleted = getDeletedFromHead(cwd.path);
      expect(deleted).toContain("gone.txt");
      expect(deleted).toContain("old.txt");
      expect(deleted).not.toContain("keep.txt");
      expect(deleted).not.toContain("new.txt");
    } finally {
      cwd.cleanup();
    }
  });

  it("returns [] for a clean working tree", () => {
    const cwd = makeTmpDir("opencode-daytona-gs-clean-");
    try {
      writeFiles(cwd.path, { "a.txt": "a" });
      gitInit(cwd.path);
      gitCommitAll(cwd.path);
      expect(getDeletedFromHead(cwd.path)).toEqual([]);
    } finally {
      cwd.cleanup();
    }
  });
});

describe("sync/git-seed · auto mode dispatch", () => {
  let provider: FakeSandboxProvider;

  beforeEach(() => {
    provider = new FakeSandboxProvider();
  });
  afterEach(async () => {
    await provider.shutdown();
  });

  async function worktreeFor(host: { cwd: { path: string } }): Promise<{
    dir: string;
    branch: string;
    dispose: () => void;
  }> {
    const wtRoot = makeTmpDir("opencode-daytona-gs-wtroot-");
    const info = makeWorktreeInfo({
      cwd: host.cwd.path,
      projectID: "proj",
      rootOverride: wtRoot.path,
    });
    createWorktree(host.cwd.path, info);
    return {
      dir: info.directory,
      branch: info.branch,
      dispose: () => wtRoot.cleanup(),
    };
  }

  it("picks clone when ls-remote sha matches local HEAD", async () => {
    const host = makeHostAndOrigin();
    const wt = await worktreeFor(host);
    try {
      const sandbox = await provider.create({});
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: wt.dir,
        worktreeBranch: wt.branch,
        sourceBranch: "main",
        remoteRoot: "/workspace",
        origin: host.bare.path,
        mode: "auto",
        bundlerOverride: async () => {
          throw new Error("bundle path must not run when probe matches");
        },
      });
      expect(outcome).toBe("clone");
      expect((sandbox as any).cloneLog).toHaveLength(1);
      expect((sandbox as any).cloneLog[0]).toMatchObject({
        url: host.bare.path,
        path: "/workspace",
        branch: "main",
      });
    } finally {
      wt.dispose();
      host.cleanup();
    }
  });

  it("falls through to bundle when local HEAD is ahead of origin", async () => {
    const host = makeHostAndOrigin({ headOnOriginEquals: false });
    const wt = await worktreeFor(host);
    try {
      const sandbox = await provider.create({});
      let bundlerRan = false;
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: wt.dir,
        worktreeBranch: wt.branch,
        sourceBranch: "main",
        remoteRoot: "/workspace",
        origin: host.bare.path,
        mode: "auto",
        bundlerOverride: async ({ destPath }) => {
          bundlerRan = true;
          writeFileSync(destPath, "FAKE_BUNDLE");
        },
      });
      expect(outcome).toBe("bundle");
      expect(bundlerRan).toBe(true);
      expect((sandbox as any).cloneLog).toEqual([]);
    } finally {
      wt.dispose();
      host.cleanup();
    }
  });

  it("falls through to bundle when origin is null", async () => {
    const cwd = makeTmpDir("opencode-daytona-gs-noorigin2-");
    try {
      writeFiles(cwd.path, { "f.txt": "" });
      gitInit(cwd.path);
      gitCommitAll(cwd.path);
      const host = { cwd };
      const wt = await worktreeFor(host);
      try {
        const sandbox = await provider.create({});
        let bundlerRan = false;
        const outcome = await seedSandboxGit({
          sandbox,
          worktreeDirectory: wt.dir,
          worktreeBranch: wt.branch,
          sourceBranch: null,
          remoteRoot: "/workspace",
          origin: null,
          mode: "auto",
          bundlerOverride: async ({ destPath }) => {
            bundlerRan = true;
            writeFileSync(destPath, "F");
          },
        });
        expect(outcome).toBe("bundle");
        expect(bundlerRan).toBe(true);
        expect((sandbox as any).cloneLog).toEqual([]);
      } finally {
        wt.dispose();
      }
    } finally {
      cwd.cleanup();
    }
  });

  it("falls through to bundle when clone throws at runtime (faults.cloneFails)", async () => {
    const host = makeHostAndOrigin();
    const wt = await worktreeFor(host);
    try {
      const sandbox = await provider.create({});
      // Force the sandbox's git.clone to blow up.
      (sandbox as any).snap.faults.cloneFails = true;
      let bundlerRan = false;
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: wt.dir,
        worktreeBranch: wt.branch,
        sourceBranch: "main",
        remoteRoot: "/workspace",
        origin: host.bare.path,
        mode: "auto",
        bundlerOverride: async ({ destPath }) => {
          bundlerRan = true;
          writeFileSync(destPath, "F");
        },
      });
      expect(outcome).toBe("bundle");
      expect(bundlerRan).toBe(true);
      // Still saw the attempt.
      expect((sandbox as any).cloneLog).toHaveLength(1);
    } finally {
      wt.dispose();
      host.cleanup();
    }
  });
});

describe("sync/git-seed · forced modes", () => {
  let provider: FakeSandboxProvider;
  beforeEach(() => (provider = new FakeSandboxProvider()));
  afterEach(async () => {
    await provider.shutdown();
  });

  it('mode="none" returns "none" and does not touch the sandbox', async () => {
    const sandbox = await provider.create({});
    const outcome = await seedSandboxGit({
      sandbox,
      worktreeDirectory: "/nope",
      worktreeBranch: "opencode/x",
      sourceBranch: null,
      remoteRoot: "/workspace",
      origin: null,
      mode: "none",
    });
    expect(outcome).toBe("none");
    expect((sandbox as any).cloneLog).toEqual([]);
    expect((sandbox as any).execLog).toEqual([]);
  });

  it('mode="bundle" always bundles, never clones', async () => {
    const host = makeHostAndOrigin();
    const wtRoot = makeTmpDir("opencode-daytona-gs-bundle-only-");
    const info = makeWorktreeInfo({
      cwd: host.cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(host.cwd.path, info);
    try {
      const sandbox = await provider.create({});
      let bundlerRan = false;
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: info.directory,
        worktreeBranch: info.branch,
        sourceBranch: "main",
        remoteRoot: "/workspace",
        origin: host.bare.path, // origin matches, but bundle is forced.
        mode: "bundle",
        bundlerOverride: async ({ destPath }) => {
          bundlerRan = true;
          writeFileSync(destPath, "F");
        },
      });
      expect(outcome).toBe("bundle");
      expect(bundlerRan).toBe(true);
      expect((sandbox as any).cloneLog).toEqual([]);
    } finally {
      wtRoot.cleanup();
      host.cleanup();
    }
  });

  it('mode="clone" throws when origin is null', async () => {
    const sandbox = await provider.create({});
    await expect(
      seedSandboxGit({
        sandbox,
        worktreeDirectory: "/nope",
        worktreeBranch: "opencode/x",
        sourceBranch: null,
        remoteRoot: "/workspace",
        origin: null,
        mode: "clone",
      }),
    ).rejects.toThrow(/no origin/i);
  });
});

describe("sync/git-seed · clone path reconciles host-side deletions", () => {
  let provider: FakeSandboxProvider;
  beforeEach(() => (provider = new FakeSandboxProvider()));
  afterEach(async () => {
    await provider.shutdown();
  });

  it("runs rm -f for each path in getDeletedFromHead after clone", async () => {
    // Host with origin matching, then delete one file so
    // getDeletedFromHead returns it. The post-clone script should
    // embed that path in an `rm -f` invocation sent to the sandbox.
    const host = makeHostAndOrigin();
    writeFiles(host.cwd.path, { "doomed.txt": "rip" });
    gitCommitAll(host.cwd.path, "add doomed");
    execFileSync("git", ["push", "-q"], { cwd: host.cwd.path });

    // Create worktree, then delete `doomed.txt` on the host so
    // getDeletedFromHead reports it. Worktrees are a fresh branch off
    // HEAD and `getDeletedFromHead(worktree)` is what git-seed uses.
    const wtRoot = makeTmpDir("opencode-daytona-gs-del-wt-");
    const info = makeWorktreeInfo({
      cwd: host.cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(host.cwd.path, info);
    rmSync(join(info.directory, "doomed.txt"));

    try {
      const sandbox = await provider.create({});
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: info.directory,
        worktreeBranch: info.branch,
        sourceBranch: "main",
        remoteRoot: "/workspace",
        origin: host.bare.path,
        mode: "auto",
        authorName: "Test Person",
        authorEmail: "test@example.com",
      });
      expect(outcome).toBe("clone");

      const execLog = (sandbox as any).execLog as string[];
      // Exactly one bash -c post-clone script should have run.
      const postClone = execLog.find(
        (s) => s.includes("checkout -B") && s.includes("rm -f"),
      );
      expect(postClone).toBeTruthy();
      expect(postClone).toContain("doomed.txt");
      expect(postClone).toContain(`checkout -B`);
      expect(postClone).toContain(info.branch);
      expect(postClone).toContain("user.name");
      expect(postClone).toContain("Test Person");
      expect(postClone).toContain("user.email");
      expect(postClone).toContain("test@example.com");
    } finally {
      wtRoot.cleanup();
      host.cleanup();
    }
  });
});

describe("sync/git-seed · bundle path runs the unbundle script in the sandbox", () => {
  let provider: FakeSandboxProvider;
  beforeEach(() => (provider = new FakeSandboxProvider()));
  afterEach(async () => {
    await provider.shutdown();
  });

  it("uploads the bundle + runs init/unbundle/symbolic-ref/reset script", async () => {
    const cwd = makeTmpDir("opencode-daytona-gs-bundle-path-");
    writeFiles(cwd.path, { "f.txt": "" });
    gitInit(cwd.path);
    gitCommitAll(cwd.path);
    const wtRoot = makeTmpDir("opencode-daytona-gs-bundle-wt-");
    const info = makeWorktreeInfo({
      cwd: cwd.path,
      projectID: "p",
      rootOverride: wtRoot.path,
    });
    createWorktree(cwd.path, info);
    try {
      const sandbox = await provider.create({});
      const outcome = await seedSandboxGit({
        sandbox,
        worktreeDirectory: info.directory,
        worktreeBranch: info.branch,
        sourceBranch: null,
        remoteRoot: "/workspace",
        origin: null,
        mode: "bundle",
        authorName: "Dev",
        authorEmail: "d@example.com",
        bundlerOverride: async ({ destPath }) => {
          writeFileSync(destPath, "bundle-bytes");
        },
      });
      expect(outcome).toBe("bundle");

      // Bundle uploaded to the conventional path.
      const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
      expect(snap.files.get("/tmp/opencode-daytona-seed.bundle")?.toString()).toBe(
        "bundle-bytes",
      );

      // Unbundle script executed.
      const script = (sandbox as any).execLog.find(
        (s: string) => s.includes("bundle unbundle") && s.includes("symbolic-ref"),
      );
      expect(script).toBeTruthy();
      expect(script).toContain("git init -q");
      expect(script).toContain("git reset --mixed HEAD");
      // The branch ref is shell-escaped into a single quoted token,
      // so "symbolic-ref HEAD 'refs/heads/opencode/<slug>'" — match
      // by the two stable halves.
      expect(script).toContain("symbolic-ref HEAD");
      expect(script).toContain(`refs/heads/`);
      expect(script).toContain(info.branch);
      expect(script).toContain(`/tmp/opencode-daytona-seed.bundle`);
      expect(script).toContain("user.name");
      expect(script).toContain("Dev");
      expect(script).toContain("user.email");
      expect(script).toContain("d@example.com");
    } finally {
      wtRoot.cleanup();
      cwd.cleanup();
    }
  });
});

describe("sync/git-seed · script builders (pure functions)", () => {
  it("buildPostCloneScript chunks large delete lists under ARG_MAX", () => {
    const many = Array.from({ length: 2500 }, (_, i) => `file-${i}.txt`);
    const script = buildPostCloneScript({
      remoteRoot: "/workspace",
      worktreeBranch: "opencode/x",
      authorName: null,
      authorEmail: null,
      deletedPaths: many,
    });
    // 2500 paths with 1000 per chunk = 3 `rm -f --` invocations.
    const rmCount = (script.match(/rm -f --/g) ?? []).length;
    expect(rmCount).toBe(3);
  });

  it("buildPostCloneScript omits identity lines when name/email are null", () => {
    const script = buildPostCloneScript({
      remoteRoot: "/w",
      worktreeBranch: "opencode/x",
      authorName: null,
      authorEmail: null,
      deletedPaths: [],
    });
    expect(script).not.toContain("user.name");
    expect(script).not.toContain("user.email");
  });

  it("buildUnbundleScript materializes a branch ref from the bundle (regression: 'ambiguous HEAD')", () => {
    // `git bundle unbundle` imports objects but does NOT create refs.
    // The script must (a) parse the bundle's head sha via
    // `git bundle list-heads` and (b) `git update-ref` it into
    // refs/heads/<branch> BEFORE pointing HEAD at that branch,
    // otherwise `git reset --mixed HEAD` fails with
    // "ambiguous argument 'HEAD': unknown revision".
    const script = buildUnbundleScript({
      remoteRoot: "/w",
      remoteBundlePath: "/tmp/x.bundle",
      worktreeBranch: "opencode/fixed",
      origin: null,
      authorName: null,
      authorEmail: null,
    });
    expect(script).toContain("git bundle list-heads");
    expect(script).toContain("git update-ref");
    // update-ref MUST come before symbolic-ref + reset --mixed.
    const updateIdx = script.indexOf("update-ref");
    const symbolicIdx = script.indexOf("symbolic-ref");
    const resetIdx = script.indexOf("reset --mixed");
    expect(updateIdx).toBeGreaterThan(0);
    expect(updateIdx).toBeLessThan(symbolicIdx);
    expect(symbolicIdx).toBeLessThan(resetIdx);
  });

  it("buildUnbundleScript wires origin + identity when provided, uses set-url as fallback", () => {
    const script = buildUnbundleScript({
      remoteRoot: "/w",
      remoteBundlePath: "/tmp/x.bundle",
      worktreeBranch: "opencode/y",
      origin: "git@github.com:foo/bar.git",
      authorName: "A",
      authorEmail: "a@b.c",
    });
    // The actual emitted script has two wrapping layers of single-quote
    // escaping (inner shellEscape per arg, outer shellEscape of the
    // whole bash -c body). Assert against the stable content substrings.
    expect(script).toContain("remote add origin");
    expect(script).toContain("git@github.com:foo/bar.git");
    expect(script).toContain("remote set-url origin");
    expect(script).toContain("user.name");
    expect(script).toContain("user.email");
    expect(script).toContain("a@b.c");
  });

  it("buildUnbundleScript produces a script that actually unbundles end-to-end (integration)", () => {
    // Build a real shallow bundle from a real git repo and run the
    // emitted bash script against a fresh empty dir. After the script
    // finishes, the target should have a working git repo on the
    // expected branch with HEAD pointing at the bundled commit.
    const source = makeTmpDir("opencode-daytona-e2e-src-");
    const scratch = makeTmpDir("opencode-daytona-e2e-scratch-");
    const target = makeTmpDir("opencode-daytona-e2e-tgt-");
    try {
      writeFiles(source.path, { "r.txt": "content" });
      gitInit(source.path);
      gitCommitAll(source.path);
      execFileSync("git", ["checkout", "-q", "-B", "feature/x"], {
        cwd: source.path,
      });

      // Mirror createShallowBundle's pipeline.
      const shallow = join(scratch.path, "shallow");
      execFileSync(
        "git",
        [
          "clone",
          "--depth=1",
          "--local",
          "--no-hardlinks",
          "--branch",
          "feature/x",
          source.path,
          shallow,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const bundlePath = join(scratch.path, "seed.bundle");
      execFileSync(
        "git",
        ["-C", shallow, "bundle", "create", bundlePath, "HEAD"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      // Stage the bundle where the emitted script expects it (we hard-
      // code /tmp/opencode-daytona-seed.bundle; rather than touching
      // /tmp, we redirect via an env var by inlining a custom path).
      const stagedBundle = join(scratch.path, "staged.bundle");
      execFileSync("cp", [bundlePath, stagedBundle]);

      const script = buildUnbundleScript({
        remoteRoot: target.path,
        remoteBundlePath: stagedBundle,
        worktreeBranch: "opencode/fixed",
        origin: null,
        authorName: null,
        authorEmail: null,
      });
      // Execute the whole emitted `bash -c '...'` string.
      execFileSync("sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });

      // Target should now be a git repo on opencode/fixed with the
      // bundled commit at HEAD.
      const head = execFileSync(
        "git",
        ["-C", target.path, "rev-parse", "--abbrev-ref", "HEAD"],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
        .toString()
        .trim();
      expect(head).toBe("opencode/fixed");
      const showHead = execFileSync(
        "git",
        ["-C", target.path, "rev-parse", "HEAD"],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
        .toString()
        .trim();
      expect(showHead).toMatch(/^[0-9a-f]{40}$/);
      // Bundle file cleaned up.
      expect(existsSync(stagedBundle)).toBe(false);
    } finally {
      source.cleanup();
      scratch.cleanup();
      target.cleanup();
    }
  });

  it("buildUnbundleScript shell-escapes single quotes in user-controlled strings", () => {
    const script = buildUnbundleScript({
      remoteRoot: "/w",
      remoteBundlePath: "/tmp/x.bundle",
      worktreeBranch: "opencode/z",
      origin: "https://example.com/repo.git",
      authorName: "O'Brien",
      authorEmail: "o'brien@example.com",
    });
    // The bash -c wrapping doubles the escaping. The raw author name
    // "O'Brien" becomes "'O'\\''Brien'" after one shellEscape, then
    // that whole sequence is re-escaped when the outer bash -c wrap
    // runs. The content "Brien" and "brien" must survive intact.
    expect(script).toContain("Brien");
    expect(script).toContain("brien@example.com");
    // Single-quote-bearing strings MUST be escaped (not passed raw),
    // which manifests as the characteristic `'\''` trigram inside the
    // outer-escaped form.
    expect(script).toMatch(/'\\''/);
  });
});
