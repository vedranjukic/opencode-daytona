/**
 * On-disk tracking of in-flight background workspace removals.
 *
 * `remove()` is fire-and-forget (see adaptor.ts) — it returns to the
 * opencode TUI immediately while the real teardown (final pull,
 * driver stop, `sandbox.delete()`, optional worktree removal) runs
 * asynchronously. If the opencode process is killed or crashes
 * before that teardown completes, the Daytona sandbox is orphaned:
 * opencode has already forgotten the workspace exists, but the
 * sandbox is still running on Daytona's infrastructure and still
 * accruing cost.
 *
 * This module persists a tiny JSON record for every pending removal
 * and exposes a `resume()` helper the adaptor calls on startup. The
 * store uses one file per workspace id so concurrent opencode
 * instances never clobber each other and atomic create/delete
 * semantics come straight from the filesystem.
 *
 * Layout: `<baseDir>/pending-removals/<workspaceId>.json`
 *
 * `baseDir` defaults to the opencode-daytona subdirectory under
 * opencode's `Global.Path.data` — same resolution rules as the
 * worktree root.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

export interface PendingRemoval {
  /** opencode WorkspaceInfo.id. Also the filename stem. */
  workspaceId: string;
  /** Daytona sandbox id. Primary target of the delete. */
  sandboxId: string;
  /** Absolute worktree path on the host (null for rsync-cwd workspaces). */
  worktreeDirectory: string | null;
  /** `opencode/<slug>` branch on the host repo (null for rsync-cwd). */
  worktreeBranch: string | null;
  /** Host cwd that hosts the worktree — needed to run git-worktree removals. */
  cwd: string | null;
  /** Whether to also tear down the local worktree + branch. */
  removeWorktree: boolean;
  /** Local timestamp when the removal was kicked off. Diagnostic only. */
  kickedAt: number;
  /** Schema tag for forward-compat. */
  schema: 1;
}

export class PendingRemovalsStore {
  private readonly dir: string;

  constructor(baseDir?: string) {
    this.dir = join(baseDir ?? defaultPendingRemovalsBase(), "pending-removals");
  }

  /**
   * Persist a new pending removal. Writes atomically via
   * tmp+rename so a crashing writer never leaves a truncated file
   * behind. Safe to call concurrently with other process instances;
   * the unique-per-id filename means they can't collide.
   */
  record(entry: PendingRemoval): void {
    mkdirSync(this.dir, { recursive: true });
    const final = this.pathFor(entry.workspaceId);
    const tmp = `${final}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry));
    renameSync(tmp, final);
  }

  /** Mark a removal finished. No-op if the file is already gone. */
  forget(workspaceId: string): void {
    const p = this.pathFor(workspaceId);
    try {
      rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }

  /**
   * List every pending removal on disk. Skips files that are
   * malformed JSON or missing required fields — a corrupt entry
   * shouldn't block resumption of the rest.
   */
  list(): PendingRemoval[] {
    if (!existsSync(this.dir)) return [];
    const out: PendingRemoval[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      const full = join(this.dir, name);
      try {
        const raw = readFileSync(full, "utf8");
        const parsed = JSON.parse(raw) as Partial<PendingRemoval>;
        if (
          parsed &&
          typeof parsed.workspaceId === "string" &&
          typeof parsed.sandboxId === "string" &&
          parsed.schema === 1
        ) {
          out.push({
            workspaceId: parsed.workspaceId,
            sandboxId: parsed.sandboxId,
            worktreeDirectory: parsed.worktreeDirectory ?? null,
            worktreeBranch: parsed.worktreeBranch ?? null,
            cwd: parsed.cwd ?? null,
            removeWorktree: Boolean(parsed.removeWorktree),
            kickedAt:
              typeof parsed.kickedAt === "number" ? parsed.kickedAt : 0,
            schema: 1,
          });
        }
      } catch {
        // Malformed entry; leave it on disk so a human can inspect.
        // We won't try to resume it.
      }
    }
    return out;
  }

  /** Absolute path for a workspace id's state file. */
  pathFor(workspaceId: string): string {
    // Sanitize minimally: workspaceId shouldn't contain path
    // separators, but guard anyway so a misbehaving caller can't
    // write outside our dir.
    const safe = workspaceId.replace(/[/\\]/g, "_");
    return join(this.dir, `${safe}.json`);
  }

  /** Test helper: full path for introspection. */
  get directory(): string {
    return this.dir;
  }
}

/**
 * Mirror `sync/worktree.ts`'s data-dir resolution: follow opencode's
 * XDG-style layout on all platforms. Users can override via
 * `OPENCODE_DATA_DIR` or `XDG_DATA_HOME`.
 */
export function defaultPendingRemovalsBase(): string {
  const explicit = process.env.OPENCODE_DATA_DIR;
  if (explicit && explicit.length > 0) return join(explicit, "opencode-daytona");
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && xdg.length > 0) return join(xdg, "opencode", "opencode-daytona");
  return join(homedir(), ".local", "share", "opencode", "opencode-daytona");
}
