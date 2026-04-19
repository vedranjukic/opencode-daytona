/**
 * Git-aware helpers used by the seeding flow.
 *
 * Nothing here talks to a sandbox — these are pure local-git operations
 * that produce:
 *   - the origin URL (if any) so we can decide between git vs rsync strategy
 *   - the current branch
 *   - the list of dirty / untracked files relative to HEAD, for diff-overlay
 */

import { execSync } from "node:child_process";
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
