/**
 * Local git-worktree lifecycle used by the daytona adaptor.
 *
 * Opencode's stock folder-worktree workspace (see sst/opencode's
 * `packages/opencode/src/worktree/index.ts`) creates worktrees under
 * `Global.Path.data/worktree/<projectID>/<name>` with branch
 * `opencode/<name>`. We mirror that layout so a daytona workspace is
 * indistinguishable from a local one on disk — the user can `cd` into
 * the worktree at any time and drive it with plain git.
 *
 * Nothing here talks to a sandbox: these are pure local-git operations
 * against the host checkout. The seeding layer takes the resulting
 * worktree directory as its `sourceRoot`; the pull-back layer syncs
 * sandbox state back into it.
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { isGitRepo } from "./git-sync.js";

export interface WorktreeInfo {
  /** Slug used as the last path segment and the branch suffix. */
  name: string;
  /** Full branch ref — always `opencode/<name>`. */
  branch: string;
  /** Absolute path to the worktree directory. */
  directory: string;
}

export interface MakeWorktreeInfoParams {
  /** Primary checkout the worktree is rooted in. */
  cwd: string;
  /**
   * Opencode project ID. The worktree path includes this segment so
   * every plugin's worktree lives under its opencode project, matching
   * opencode's stock layout.
   */
  projectID: string;
  /**
   * Optional human-friendly seed. When set, the slug is derived from it
   * (with a random disambiguator if the base name collides). Otherwise
   * we generate a fully random slug.
   */
  name?: string;
  /**
   * Override the base data directory. Defaults to opencode's canonical
   * `Global.Path.data/worktree`.
   */
  rootOverride?: string;
  /** Cap on slug-collision retries. */
  maxAttempts?: number;
}

const DEFAULT_MAX_ATTEMPTS = 32;

/**
 * Resolve the worktree root directory the same way opencode does
 * internally, so our worktrees sit next to (or are indistinguishable
 * from) its own.
 *
 * Opencode's `Global.Path.data` uses XDG-style paths on ALL platforms
 * (including macOS — it does NOT fall back to
 * `~/Library/Application Support`), so we mirror that convention.
 *
 *   OPENCODE_DATA_DIR   → $OPENCODE_DATA_DIR/worktree  (explicit)
 *   XDG_DATA_HOME       → $XDG_DATA_HOME/opencode/worktree
 *   default (all OSes)  → ~/.local/share/opencode/worktree
 */
export function defaultWorktreeRoot(): string {
  const explicit = process.env.OPENCODE_DATA_DIR;
  if (explicit && explicit.length > 0) return join(explicit, "worktree");
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && xdg.length > 0) return join(xdg, "opencode", "worktree");
  return join(homedir(), ".local", "share", "opencode", "worktree");
}

/**
 * Pick a unique {name, branch, directory} for a fresh worktree.
 *
 * Mirrors opencode's `makeWorktreeInfo`: preferred base name first, then
 * fall back to appending a random slug until we find a directory that
 * doesn't exist and a branch ref that isn't taken. Throws after
 * `maxAttempts` collisions — that's a strong signal the user has an
 * absurd number of open workspaces.
 */
export function makeWorktreeInfo(p: MakeWorktreeInfoParams): WorktreeInfo {
  if (!isGitRepo(p.cwd)) {
    throw new Error(
      `makeWorktreeInfo: ${p.cwd} is not a git work tree; worktrees are git-only.`,
    );
  }
  const root = p.rootOverride ?? defaultWorktreeRoot();
  const base = join(root, p.projectID);

  const preferred = p.name ? slugify(p.name) : null;
  const max = p.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  for (let attempt = 0; attempt < max; attempt++) {
    const name =
      preferred && attempt === 0
        ? preferred
        : preferred
          ? `${preferred}-${randomSlug()}`
          : randomSlug();
    const branch = `opencode/${name}`;
    const directory = join(base, name);
    if (existsSync(directory)) continue;
    if (branchExists(p.cwd, branch)) continue;
    return { name, branch, directory };
  }
  throw new Error(
    `makeWorktreeInfo: failed to generate a unique worktree name after ${max} attempts`,
  );
}

/**
 * Create a fresh git worktree at `info.directory` tracking a brand new
 * branch `info.branch` pointing at the current HEAD of `cwd`.
 *
 *   `git worktree add --no-checkout -b <branch> <dir> HEAD`
 *   `git -C <dir> reset --hard HEAD`
 *
 * The two-step is deliberate: `--no-checkout` + `reset --hard` matches
 * opencode's internal flow and keeps the HEAD ref write fault-tolerant
 * (a failure between the two steps leaves an empty worktree we can
 * retry cleanly).
 */
export function createWorktree(cwd: string, info: WorktreeInfo): void {
  mkdirSync(dirname(info.directory), { recursive: true });
  runGit(cwd, [
    "worktree",
    "add",
    "--no-checkout",
    "-b",
    info.branch,
    info.directory,
    "HEAD",
  ]);
  runGit(info.directory, ["reset", "--hard", "HEAD"]);
}

/**
 * Overlay the host cwd's dirty + untracked files (filtered through
 * the shared ignore ruleset) into `directory`, so the worktree's
 * starting state matches the user's actual working tree — not just
 * HEAD. Files removed locally but present at HEAD are left alone so
 * the user doesn't lose committed work they may still want in the
 * sandbox; if they've explicitly `rm`-d something and want that
 * reflected, it'll come across on the next sandbox → worktree sync.
 *
 * Returns the list of relative paths that were overlaid.
 */
export interface OverlayDirtyParams {
  cwd: string;
  directory: string;
  /** Paths relative to `cwd`, already filtered through the ignore rules. */
  files: string[];
}

export function overlayDirty(p: OverlayDirtyParams): string[] {
  const copied: string[] = [];
  for (const rel of p.files) {
    const src = join(p.cwd, rel);
    const dst = join(p.directory, rel);
    let st;
    try {
      st = statSync(src, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!st) continue;
    mkdirSync(dirname(dst), { recursive: true });
    try {
      // Preserve symlinks verbatim; regular files get byte-copied.
      const linkTarget = safeReadlink(src);
      if (linkTarget != null) {
        try {
          rmSync(dst, { force: true });
        } catch {
          /* ignore */
        }
        symlinkSync(linkTarget, dst);
      } else {
        copyFileSync(src, dst);
      }
      copied.push(rel);
    } catch {
      // Swallow per-file failures; the worktree still has HEAD at least.
    }
  }
  return copied;
}

/**
 * Remove a worktree cleanly: prune the worktree entry, delete the
 * branch, and ensure the directory is gone.
 *
 * We run `git worktree remove --force` first so git's metadata stays
 * consistent; we then best-effort `rm -rf` the dir in case git left
 * stale files behind (can happen if a process inside the worktree is
 * still holding a file handle on Windows/WSL).
 *
 * If the worktree directory doesn't exist or has already been pruned,
 * this is a no-op.
 */
export function removeWorktree(cwd: string, info: WorktreeInfo): void {
  try {
    runGit(cwd, ["worktree", "remove", "--force", info.directory]);
  } catch {
    // Worktree may already be detached / pruned. Keep going.
  }
  if (existsSync(info.directory)) {
    try {
      rmSync(info.directory, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    runGit(cwd, ["branch", "-D", info.branch]);
  } catch {
    // Branch may already be gone, or someone checked it out elsewhere.
  }
}

// ── internals ──────────────────────────────────────────────────────

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

function branchExists(cwd: string, branch: string): boolean {
  try {
    execFileSync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      { cwd, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

function safeReadlink(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 40) || "workspace";
}

const ADJECTIVES = [
  "brave",
  "clever",
  "quiet",
  "eager",
  "gentle",
  "lucky",
  "swift",
  "bold",
  "kind",
  "mighty",
  "lively",
  "happy",
  "sunny",
  "bright",
  "calm",
  "keen",
];
const NOUNS = [
  "cabin",
  "eagle",
  "river",
  "forest",
  "meadow",
  "harbor",
  "beacon",
  "falcon",
  "lantern",
  "compass",
  "summit",
  "valley",
  "brook",
  "harvest",
  "willow",
  "mariner",
];

function randomSlug(): string {
  const a = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const n = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  return `${a}-${n}`;
}
