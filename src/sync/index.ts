/**
 * Code seeding entry point.
 *
 * `seedCode` orchestrates the two strategies described in the plan:
 *   - `git`  : let the sandbox clone the origin, then overlay local diff.
 *   - `rsync`: ship the entire cwd filtered through the ignore ruleset.
 *
 * The transport is selected based on detected local capabilities
 * (`ssh`, `rsync`) with the SDK file-upload path as an always-available
 * last resort. Tests can force a transport via `params.transport`.
 */

import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { readdir } from "node:fs/promises";
import { buildFilterRules, type IgnoreConfig } from "./ignore.js";
import { getDirtyAndUntracked } from "./git-sync.js";
import { SshClient, SshUnavailableError, detectCapabilities } from "../ssh/client.js";
import { rsyncOverSsh, tarPipeOverSsh } from "./ssh-upload.js";
import type { SandboxInstance } from "../providers/types.js";

export type Transport = "auto" | "rsync-ssh" | "tar-ssh" | "sdk";

export interface SeedParams {
  cwd: string;
  sandbox: SandboxInstance;
  strategy: "git" | "rsync";
  gitOrigin: string | null;
  ignore: IgnoreConfig;
  remoteRoot: string;
  branch?: string | null;
  /** Defaults to "auto". */
  transport?: Transport;
  /** Reuse an existing SshClient (so it shares the ControlMaster). */
  ssh?: SshClient | null;
}

export async function seedCode(params: SeedParams): Promise<void> {
  const rules = buildFilterRules(params.ignore);
  const transport = await pickTransport(params);

  // If git strategy, kick off clone first. The sandbox git helper handles
  // auth-less public clones; private repos fall through to local rsync of
  // the whole tree (which preserves .git metadata and commits).
  if (params.strategy === "git" && params.gitOrigin) {
    await params.sandbox.git.clone(
      params.gitOrigin,
      params.remoteRoot,
      params.branch ?? undefined,
    );
    const dirty = getDirtyAndUntracked(params.cwd).filter((p) =>
      rules.shouldInclude(p),
    );
    if (dirty.length === 0) return;
    await pushFiles(params, transport, dirty, rules.toRsyncFilter());
    return;
  }

  // rsync strategy: enumerate cwd minus ignores, push everything.
  const allFiles = await enumerateFiles(params.cwd);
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
          localRoot: p.cwd,
          remoteRoot: p.remoteRoot,
          filterBody,
          filesFrom: files,
        });
      } else {
        await tarPipeOverSsh(ssh, {
          localRoot: p.cwd,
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
  await uploadViaSdk(p.sandbox, p.cwd, p.remoteRoot, files);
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
