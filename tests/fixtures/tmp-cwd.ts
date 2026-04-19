/**
 * Build temporary working directories for sync tests. Each helper returns
 * the path and a cleanup function. Tests should always call cleanup in a
 * finally block.
 */

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

export interface TmpCwd {
  readonly path: string;
  readonly cleanup: () => void;
}

export function makeTmpDir(prefix = "opencode-daytona-"): TmpCwd {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return {
    path,
    cleanup: () => {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

export function gitInit(root: string, remote?: string): void {
  execSync("git init -q", { cwd: root });
  execSync("git config user.email test@example.com", { cwd: root });
  execSync("git config user.name Test", { cwd: root });
  if (remote) execSync(`git remote add origin ${remote}`, { cwd: root });
}

export function gitCommitAll(root: string, message = "init"): void {
  execSync("git add -A", { cwd: root });
  execSync(`git commit -q -m "${message}"`, { cwd: root });
}
