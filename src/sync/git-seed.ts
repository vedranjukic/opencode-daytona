/**
 * In-sandbox git repository bootstrapping.
 *
 * The post-worktree seeding flow populates the sandbox's working root
 * with plain files (via rsync), but excludes `.git/`. That leaves the
 * sandbox as a non-git directory unless we do something extra.
 *
 * This module owns that "something extra":
 *
 *   - "auto"   (default): probe `git ls-remote origin` on the host. If
 *              it returns the same sha as the worktree's HEAD, we
 *              optimistically run `sandbox.git.clone(origin)`. On
 *              probe miss or clone failure, fall back to bundle.
 *   - "clone"  force the clone path; any failure throws.
 *   - "bundle" force the shallow-bundle path (self-contained).
 *   - "none"   skip entirely; sandbox is left without a .git.
 *
 * Both successful paths leave the sandbox on branch `opencode/<slug>`
 * with `remote.origin.url` set (if one was configured on the host)
 * and `user.name` / `user.email` populated from the host's global git
 * config so commits made inside the sandbox carry a sensible identity.
 *
 * Post-clone we ALSO run an `rm -f` sweep for files the host has
 * deleted relative to HEAD (see `getDeletedFromHead`). Without this
 * the sandbox's `git status` would misrepresent the host's state —
 * the rsync overlay uses `--files-from` and never deletes anything.
 * The bundle path doesn't need this step because `git init` starts
 * with an empty working tree that the rsync then fills exactly.
 */

import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import type { SandboxInstance } from "../providers/types.js";
import type { SshClient } from "../ssh/client.js";
import {
  getDeletedFromHead,
  getHeadSha,
  lsRemoteSha,
} from "./git-sync.js";

export type SeedGitMode = "auto" | "clone" | "bundle" | "none";
export type SeedGitOutcome = "clone" | "bundle" | "none";

export interface SeedGitParams {
  sandbox: SandboxInstance;
  /**
   * Reused SSH client, if one is already warmed up. The bundle
   * upload prefers `scp`/`rsync` over SSH when available; falls back
   * to the Daytona SDK `fs.uploadFile` path when not.
   */
  ssh?: SshClient | null;
  /** Host-side worktree directory. Always a git worktree. */
  worktreeDirectory: string;
  /** User's original branch at configure time (what origin has). */
  sourceBranch: string | null;
  /** `opencode/<slug>` branch the sandbox should end up on. */
  worktreeBranch: string;
  /** Absolute path inside the sandbox where the repo should live. */
  remoteRoot: string;
  /** Origin URL from the host, or null if no `origin` remote. */
  origin: string | null;
  mode: SeedGitMode;
  /** Host-global `user.name` / `user.email`, forwarded into the sandbox. */
  authorName?: string | null;
  authorEmail?: string | null;
  /**
   * Test hook. Production callers leave this undefined; tests inject a
   * stub that skips the real `git clone ... | git bundle create ...`
   * pipeline and just writes a predictable dummy file.
   */
  bundlerOverride?: (args: {
    worktreeDirectory: string;
    worktreeBranch: string;
    destPath: string;
  }) => Promise<void>;
}

const REMOTE_BUNDLE_PATH = "/tmp/opencode-daytona-seed.bundle";
const LS_REMOTE_TIMEOUT_MS = 5000;
// Upper-bound the `rm -f <paths...>` command line to stay well under
// typical ARG_MAX (~128 KiB on Linux). 1000 paths per invocation is a
// comfortable middle ground for realistic repo sizes.
const RM_CHUNK_SIZE = 1000;

export async function seedSandboxGit(
  p: SeedGitParams,
): Promise<SeedGitOutcome> {
  if (p.mode === "none") return "none";

  if (p.mode === "clone") {
    if (!p.origin) {
      throw new Error(
        "seedSandboxGit: mode='clone' but cwd has no origin remote",
      );
    }
    await runClonePath(p, p.origin, p.sourceBranch ?? p.worktreeBranch);
    return "clone";
  }

  if (p.mode === "bundle") {
    await runBundlePath(p);
    return "bundle";
  }

  // mode === "auto"
  if (p.origin && p.sourceBranch) {
    const localSha = getHeadSha(p.worktreeDirectory);
    const remoteSha = await lsRemoteSha(
      p.worktreeDirectory,
      "origin",
      p.sourceBranch,
      { timeoutMs: LS_REMOTE_TIMEOUT_MS },
    );
    if (localSha && remoteSha && localSha === remoteSha) {
      try {
        await runClonePath(p, p.origin, p.sourceBranch);
        return "clone";
      } catch {
        // Clone may have failed for reasons only observable at runtime
        // (auth, network inside the sandbox, etc.). Fall through to the
        // self-contained bundle path.
      }
    }
  }

  await runBundlePath(p);
  return "bundle";
}

// ── Clone path ──────────────────────────────────────────────────────

async function runClonePath(
  p: SeedGitParams,
  origin: string,
  branch: string,
): Promise<void> {
  await p.sandbox.git.clone(origin, p.remoteRoot, branch);

  // Rename whatever branch the clone landed on to the worktree branch
  // so if the agent later `git push`es, it pushes `opencode/<slug>`
  // which matches the local worktree. Also set the author identity
  // while we're here, and reconcile host-side deletions.
  const deleted = getDeletedFromHead(p.worktreeDirectory);
  const script = buildPostCloneScript({
    remoteRoot: p.remoteRoot,
    worktreeBranch: p.worktreeBranch,
    authorName: p.authorName ?? null,
    authorEmail: p.authorEmail ?? null,
    deletedPaths: deleted,
  });
  const res = await p.sandbox.process.executeCommand(script);
  if (typeof res.exitCode === "number" && res.exitCode !== 0) {
    throw new Error(
      `post-clone script failed (exit ${res.exitCode}): ${res.result ?? ""}`,
    );
  }
}

/**
 * Build a single `bash -c` string that drives the post-clone
 * reconciliation. Splits the `rm -f` over multiple chunks so a repo
 * with many deletes can't blow the ARG_MAX ceiling. Empty values are
 * skipped with `[ -n "<x>" ] && …` guards.
 */
export function buildPostCloneScript(args: {
  remoteRoot: string;
  worktreeBranch: string;
  authorName: string | null;
  authorEmail: string | null;
  deletedPaths: string[];
}): string {
  const lines: string[] = [
    "set -e",
    `cd ${shellEscape(args.remoteRoot)}`,
    `git checkout -B ${shellEscape(args.worktreeBranch)}`,
  ];
  if (args.authorName) {
    lines.push(`git config user.name ${shellEscape(args.authorName)}`);
  }
  if (args.authorEmail) {
    lines.push(`git config user.email ${shellEscape(args.authorEmail)}`);
  }
  for (let i = 0; i < args.deletedPaths.length; i += RM_CHUNK_SIZE) {
    const chunk = args.deletedPaths
      .slice(i, i + RM_CHUNK_SIZE)
      .map(shellEscape)
      .join(" ");
    lines.push(`rm -f -- ${chunk}`);
  }
  return `bash -c ${shellEscape(lines.join("\n"))}`;
}

// ── Bundle path ─────────────────────────────────────────────────────

async function runBundlePath(p: SeedGitParams): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "opencode-daytona-bundle-"));
  const bundlePath = join(scratch, "seed.bundle");
  try {
    if (p.bundlerOverride) {
      await p.bundlerOverride({
        worktreeDirectory: p.worktreeDirectory,
        worktreeBranch: p.worktreeBranch,
        destPath: bundlePath,
      });
    } else {
      createShallowBundle({
        worktreeDirectory: p.worktreeDirectory,
        worktreeBranch: p.worktreeBranch,
        scratchDir: scratch,
        destPath: bundlePath,
      });
    }

    await uploadBundle(p.sandbox, p.ssh ?? null, bundlePath);

    const script = buildUnbundleScript({
      remoteRoot: p.remoteRoot,
      remoteBundlePath: REMOTE_BUNDLE_PATH,
      worktreeBranch: p.worktreeBranch,
      origin: p.origin,
      authorName: p.authorName ?? null,
      authorEmail: p.authorEmail ?? null,
    });
    const res = await p.sandbox.process.executeCommand(script);
    if (typeof res.exitCode === "number" && res.exitCode !== 0) {
      throw new Error(
        `git bundle unbundle failed (exit ${res.exitCode}): ${res.result ?? ""}`,
      );
    }
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Produce a shallow (depth=1) bundle of the worktree's current branch.
 *
 * `git bundle` doesn't accept `--depth` directly, so we first clone
 * the worktree into a scratch directory with `--depth=1 --local`
 * (fast; git hardlinks objects when possible and `--local` tolerates
 * secondary worktrees as the source) and then bundle HEAD from that
 * shallow clone.
 */
export function createShallowBundle(args: {
  worktreeDirectory: string;
  worktreeBranch: string;
  scratchDir: string;
  destPath: string;
}): void {
  const shallowDir = join(args.scratchDir, "shallow");
  execFileSync(
    "git",
    [
      "clone",
      "--depth=1",
      "--local",
      "--no-hardlinks",
      "--branch",
      args.worktreeBranch,
      args.worktreeDirectory,
      shallowDir,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  execFileSync(
    "git",
    ["-C", shallowDir, "bundle", "create", args.destPath, "HEAD"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function uploadBundle(
  sandbox: SandboxInstance,
  ssh: SshClient | null,
  localPath: string,
): Promise<void> {
  // The SDK path always works (it's what the Daytona username-token
  // grants hit) and bundles are modest in size, so prefer it for
  // simplicity over spinning up scp. If a future workload needs the
  // multiplexed-ssh fast path, that's a drop-in change here.
  void ssh; // reserved for a future scp/rsync fast path
  const buf = readFileSync(localPath);
  await sandbox.fs.uploadFile(buf, REMOTE_BUNDLE_PATH);
}

/**
 * Build a single `bash -c` string that turns an uploaded bundle into
 * a live git repo at `remoteRoot`. Starts from an empty directory;
 * the rsync overlay runs *after* this and fills the working tree.
 *
 * Key subtlety: `git bundle unbundle` imports the packfile objects
 * but does NOT create any branch refs — it just prints the bundle's
 * advertised ref names. So after `unbundle` the commit exists as a
 * loose object with nothing pointing at it, and `git symbolic-ref
 * HEAD refs/heads/<branch>` followed by `git reset --mixed HEAD`
 * fails with "ambiguous argument 'HEAD': unknown revision" because
 * the branch doesn't exist yet.
 *
 * Fix: resolve the bundle's HEAD sha via `git bundle list-heads`,
 * then `git update-ref` it into `refs/heads/<worktreeBranch>` before
 * we point HEAD at the branch. Now `reset --mixed` can seed the
 * index from the newly-created branch ref.
 */
export function buildUnbundleScript(args: {
  remoteRoot: string;
  remoteBundlePath: string;
  worktreeBranch: string;
  origin: string | null;
  authorName: string | null;
  authorEmail: string | null;
}): string {
  const bundle = shellEscape(args.remoteBundlePath);
  const branchRef = `refs/heads/${args.worktreeBranch}`;
  const lines: string[] = [
    "set -e",
    `mkdir -p ${shellEscape(args.remoteRoot)}`,
    `cd ${shellEscape(args.remoteRoot)}`,
    "git init -q",
    `git bundle unbundle ${bundle}`,
    // Parse the bundle's advertised HEAD sha and materialize it as a
    // real branch ref. `bundle list-heads` emits `<sha> <refname>` per
    // line; the first column of the first line is what we want (the
    // bundle was created from `git bundle create <file> HEAD`).
    `bundle_sha=$(git bundle list-heads ${bundle} | awk 'NR==1 {print $1}')`,
    'if [ -z "$bundle_sha" ]; then echo "bundle has no refs" >&2; exit 1; fi',
    `git update-ref ${shellEscape(branchRef)} "$bundle_sha"`,
    `git symbolic-ref HEAD ${shellEscape(branchRef)}`,
    "git reset --mixed HEAD",
  ];
  if (args.origin) {
    lines.push(
      `git remote add origin ${shellEscape(args.origin)} 2>/dev/null || git remote set-url origin ${shellEscape(args.origin)}`,
    );
  }
  if (args.authorName) {
    lines.push(`git config user.name ${shellEscape(args.authorName)}`);
  }
  if (args.authorEmail) {
    lines.push(`git config user.email ${shellEscape(args.authorEmail)}`);
  }
  lines.push(`rm -f ${bundle}`);
  return `bash -c ${shellEscape(lines.join("\n"))}`;
}

// ── Utilities ───────────────────────────────────────────────────────

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Read a key from the host's global git config. Returns null for any
 * error path (missing config, git not on PATH, empty value). Used by
 * the adaptor to source `user.name` / `user.email` once at create
 * time.
 */
export function readGitConfig(key: string): string | null {
  try {
    const out = execSync(`git config --global --get ${shellEscape(key)}`, {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out || null;
  } catch {
    return null;
  }
}
