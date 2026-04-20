/**
 * Code seeding entry point.
 *
 * `seedCode` pushes a single `sourceRoot` directory into the sandbox's
 * workspace root, filtered through the ignore ruleset. The adaptor is
 * responsible for choosing `sourceRoot`:
 *   - git repos: a freshly-created local worktree (see `./worktree.ts`)
 *     which already holds HEAD + dirty overlay in one consistent tree.
 *   - non-git: the user's cwd itself.
 *
 * Seeding is now always a simple one-way push. The in-sandbox
 * `git clone` path has been removed: every commit the sandbox might
 * need comes across via the local worktree, and the worktree is what
 * receives sandbox-side changes back on pull-down.
 *
 * The transport is selected based on detected local capabilities
 * (`ssh`, `rsync`) with the SDK file-upload path as an always-available
 * last resort. Tests can force a transport via `params.transport`.
 */

import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { readdir } from "node:fs/promises";
import { buildFilterRules, type IgnoreConfig } from "./ignore.js";
import { SshClient, SshUnavailableError, detectCapabilities } from "../ssh/client.js";
import { rsyncOverSsh, tarPipeOverSsh } from "./ssh-upload.js";
import type { SandboxInstance } from "../providers/types.js";

export type Transport = "auto" | "rsync-ssh" | "tar-ssh" | "sdk";

export interface SeedParams {
  /**
   * Directory to push into the sandbox. For git-backed workspaces this
   * is the local worktree (already populated with HEAD + dirty
   * overlay); for non-git this is the user's raw cwd.
   */
  sourceRoot: string;
  sandbox: SandboxInstance;
  ignore: IgnoreConfig;
  remoteRoot: string;
  /** Defaults to "auto". */
  transport?: Transport;
  /** Reuse an existing SshClient (so it shares the ControlMaster). */
  ssh?: SshClient | null;
}

export async function seedCode(params: SeedParams): Promise<void> {
  const rules = buildFilterRules(params.ignore);
  const transport = await pickTransport(params);

  const allFiles = await enumerateFiles(params.sourceRoot);
  const included = allFiles.filter((p) => rules.shouldInclude(p));
  if (included.length === 0) return;
  await pushFiles(params, transport, included, rules.toRsyncFilter());
}

async function pickTransport(p: SeedParams): Promise<Transport> {
  if (p.transport && p.transport !== "auto") return p.transport;
  const caps = detectCapabilities();
  if (caps.ssh && caps.rsync) return "rsync-ssh";
  if (caps.ssh) return "tar-ssh";
  return "sdk";
}

async function pushFiles(
  p: SeedParams,
  transport: Transport,
  files: string[],
  filterBody: string,
): Promise<void> {
  if (transport === "rsync-ssh" || transport === "tar-ssh") {
    const ssh =
      p.ssh ??
      new SshClient({ sandbox: p.sandbox });
    try {
      if (transport === "rsync-ssh") {
        await rsyncOverSsh(ssh, {
          localRoot: p.sourceRoot,
          remoteRoot: p.remoteRoot,
          filterBody,
          filesFrom: files,
        });
      } else {
        await tarPipeOverSsh(ssh, {
          localRoot: p.sourceRoot,
          remoteRoot: p.remoteRoot,
          filesFrom: files,
        });
      }
      return;
    } catch (err) {
      // Daytona grants that only carry a username-token (no private key)
      // can't drive a local `ssh`/`rsync` process. Fall through to the
      // SDK upload path in that case. Other ssh errors bubble up.
      if (!(err instanceof SshUnavailableError)) throw err;
    }
  }

  // SDK fallback: upload each file individually.
  await uploadViaSdk(p.sandbox, p.sourceRoot, p.remoteRoot, files);
}

async function uploadViaSdk(
  sandbox: SandboxInstance,
  localRoot: string,
  remoteRoot: string,
  files: string[],
): Promise<void> {
  for (const rel of files) {
    const abs = join(localRoot, rel);
    let content: Buffer;
    try {
      content = readFileSync(abs);
    } catch {
      continue; // skip anything that disappeared mid-enumeration
    }
    const remotePath = posix.join(remoteRoot, rel.replace(/\\/g, "/"));
    await sandbox.fs.uploadFile(content, remotePath);
  }
}

async function enumerateFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      const r = rel ? posix.join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        await walk(abs, r);
      } else if (e.isFile() || e.isSymbolicLink()) {
        try {
          statSync(abs); // resolve symlinks; skip broken
          out.push(r);
        } catch {
          /* skip */
        }
      }
    }
  }
  await walk(root, "");
  return out;
}
