/**
 * Git-aware helpers used by the seeding flow.
 *
 * Nothing here talks to a sandbox — these are pure local-git operations
 * that produce:
 *   - the origin URL (if any) so we can decide between git vs rsync strategy
 *   - the current branch
 *   - the list of dirty / untracked files relative to HEAD, for diff-overlay
 */

import { execSync, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function isGitRepo(cwd: string): boolean {
  try {
    execSync("git rev-parse --is-inside-work-tree", {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function getOrigin(cwd: string): string | null {
  if (!isGitRepo(cwd)) return null;
  try {
    const out = execSync("git remote get-url origin", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out || null;
  } catch {
    return null;
  }
}

export function getCurrentBranch(cwd: string): string | null {
  if (!isGitRepo(cwd)) return null;
  try {
    const out = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    if (!out || out === "HEAD") return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * Paths (relative to `cwd`) that differ from HEAD — modified files plus
 * untracked files not hidden by `.gitignore`. Used to build the diff
 * overlay for the "git" seeding strategy.
 */
export function getDirtyAndUntracked(cwd: string): string[] {
  if (!isGitRepo(cwd)) return [];
  const out = execSync(
    "git status --porcelain=v1 --untracked-files=all",
    { cwd },
  ).toString();
  const paths: string[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    // porcelain v1: "XY path" (X=index, Y=worktree); rename lines use " -> "
    const rest = line.slice(3);
    const path = rest.includes(" -> ") ? rest.split(" -> ")[1] : rest;
    if (path && existsSync(join(cwd, path))) paths.push(path);
  }
  return paths;
}

/**
 * Paths the host has removed relative to HEAD — i.e. files that exist
 * at HEAD but are now missing from the working tree, staged deletions,
 * and the "old" side of `R  old -> new` rename lines. The "new" side of
 * a rename is handled by `getDirtyAndUntracked` (which picks up the
 * post-rename path).
 *
 * Used by the clone branch of `git-seed`: the sandbox's `git clone`
 * populates its working tree from origin's HEAD, which still contains
 * the files the host has since deleted. Our rsync overlay is
 * `--files-from` based and only pushes listed paths, so it doesn't
 * delete anything. Without an explicit `rm` pass, `git status` inside
 * the sandbox would fail to report those files as deleted.
 */
export function getDeletedFromHead(cwd: string): string[] {
  if (!isGitRepo(cwd)) return [];
  let out: string;
  try {
    out = execSync(
      "git status --porcelain=v1 --untracked-files=no",
      { cwd },
    ).toString();
  } catch {
    return [];
  }
  const deleted: string[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    // Status columns live in positions 0 and 1; path starts at 3.
    const index = line[0] ?? " ";
    const worktree = line[1] ?? " ";
    const rest = line.slice(3);
    if (index === "R" || worktree === "R" || index === "C" || worktree === "C") {
      // Renames and copies come as "R  old -> new" / "C  old -> new".
      // The old side is implicitly deleted for renames (copy leaves old
      // in place — skip it). We only count "R".
      if ((index === "R" || worktree === "R") && rest.includes(" -> ")) {
        const [oldPath] = rest.split(" -> ");
        if (oldPath) deleted.push(oldPath);
      }
      continue;
    }
    if (index === "D" || worktree === "D") {
      if (rest) deleted.push(rest);
    }
  }
  return deleted;
}

/** `git rev-parse HEAD` — null if the repo has no HEAD (empty repo). */
export function getHeadSha(cwd: string): string | null {
  if (!isGitRepo(cwd)) return null;
  try {
    const out = execSync("git rev-parse HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * `git ls-remote <remote> refs/heads/<branch>` with a short timeout.
 * Returns the remote-side sha on success, `null` for any error path
 * (no such remote, offline, timeout, absent branch). The timeout
 * matters: a dead origin must not block `create()` for a minute.
 */
export function lsRemoteSha(
  cwd: string,
  remote: string,
  branch: string,
  opts: { timeoutMs?: number } = {},
): Promise<string | null> {
  if (!isGitRepo(cwd)) return Promise.resolve(null);
  const timeoutMs = opts.timeoutMs ?? 5000;
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["ls-remote", remote, `refs/heads/${branch}`],
      { cwd, timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const first = stdout.toString().split("\n")[0]?.trim();
        if (!first) {
          resolve(null);
          return;
        }
        // Format: "<sha>\t<ref>"
        const sha = first.split(/\s+/)[0];
        resolve(sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null);
      },
    );
    child.on("error", () => resolve(null));
  });
}
