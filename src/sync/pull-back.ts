/**
 * Reverse-sync: materialize sandbox state back into the local worktree.
 *
 * This is the counterpart to `seedCode` (host -> sandbox). Both modes
 * of the sync driver (on-demand + continuous) call `pullOnce` here.
 *
 * The plumbing is deliberately git-agnostic: we rsync the sandbox's
 * working-tree files into the worktree and let the user drive git
 * manually on the host ("the worktree is the merge staging area").
 * Commits made inside the sandbox are expected to be pushed via the
 * MITM'd `git push` flow straight to origin, not shuttled back through
 * our machinery — keeps pull-back simple and lets the worktree's
 * branch always be a pure fast-forwardable superset of the sandbox's
 * uncommitted edits.
 *
 * The transport layer mirrors seedCode's: rsync-ssh preferred, then
 * tar-over-ssh, then SDK fallback. The SDK fallback doesn't have a
 * general-purpose `list files` primitive, so reverse-SDK is modeled
 * as "enumerate via `find` over exec, download the diff" — slow but
 * correct. Tests that use FakeSandbox mock this path out.
 */

import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, posix } from "node:path";
import { tmpdir } from "node:os";
import { writeFile } from "node:fs/promises";
import { buildFilterRules, type IgnoreConfig } from "./ignore.js";
import { SshClient, SshUnavailableError, detectCapabilities } from "../ssh/client.js";
import type { SandboxInstance } from "../providers/types.js";
import type { Transport } from "./index.js";

export interface PullBackParams {
  sandbox: SandboxInstance;
  /** Sandbox-side absolute path to pull from (the opencode workspace root). */
  remoteRoot: string;
  /** Host-side absolute path to pull into (the local worktree directory). */
  worktreeDirectory: string;
  ignore: IgnoreConfig;
  /** Defaults to "auto". */
  transport?: Transport;
  /** Reuse an existing SshClient so it shares the ControlMaster. */
  ssh?: SshClient | null;
}

/**
 * Run one reverse-sync. Safe to call repeatedly; idempotent.
 *
 * Ordering: we *don't* pass `--delete` so a local file the user
 * created in the worktree but that doesn't (yet) exist in the sandbox
 * is preserved. The user's worktree is authoritative for what they
 * want to keep; the sandbox is authoritative for what the agent
 * produced. Union is the safer default.
 */
export async function pullOnce(p: PullBackParams): Promise<void> {
  const rules = buildFilterRules(p.ignore);
  const transport = await pickTransport(p);

  if (transport === "rsync-ssh" || transport === "tar-ssh") {
    const ssh = p.ssh ?? new SshClient({ sandbox: p.sandbox });
    try {
      if (transport === "rsync-ssh") {
        await rsyncReverse(ssh, {
          remoteRoot: p.remoteRoot,
          localRoot: p.worktreeDirectory,
          filterBody: rules.toRsyncFilter(),
        });
      } else {
        await tarReverse(ssh, {
          remoteRoot: p.remoteRoot,
          localRoot: p.worktreeDirectory,
        });
      }
      return;
    } catch (err) {
      if (!(err instanceof SshUnavailableError)) throw err;
    }
  }

  await pullViaSdk(p.sandbox, p.remoteRoot, p.worktreeDirectory, rules);
}

async function pickTransport(p: PullBackParams): Promise<Transport> {
  if (p.transport && p.transport !== "auto") return p.transport;
  const caps = detectCapabilities();
  if (caps.ssh && caps.rsync) return "rsync-ssh";
  if (caps.ssh) return "tar-ssh";
  return "sdk";
}

interface ReverseRsyncParams {
  remoteRoot: string;
  localRoot: string;
  filterBody: string;
}

async function rsyncReverse(ssh: SshClient, p: ReverseRsyncParams): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "opencode-daytona-pull-"));
  try {
    const filterPath = join(tmp, "filter");
    writeFileSync(filterPath, p.filterBody);

    mkdirSync(p.localRoot, { recursive: true });

    // `--partial` + `--partial-dir`: a large file transfer that gets
    //   interrupted (host goes offline mid-tick, laptop sleeps during
    //   rsync, Daytona grant expires mid-stream, ...) lands in
    //   `<dest>/.opencode-partial/` instead of being deleted. The next
    //   tick picks up where the previous one stopped. Without this,
    //   every retry restarts from byte 0 — a flaky connection on a
    //   large artifact could keep the file from ever completing.
    // `--timeout=60`: a half-dead connection that accepts TCP but
    //   stalls would otherwise block rsync forever. 60s of I/O silence
    //   triggers a fast failure; the driver's next tick retries.
    const args = [
      "-aHAX",
      "--partial",
      "--partial-dir=.opencode-partial",
      "--timeout=60",
      "--compress-level=1",
      `--filter=. ${filterPath}`,
      `${ssh.hostAlias}:${p.remoteRoot}/`,
      p.localRoot.endsWith("/") ? p.localRoot : p.localRoot + "/",
    ];
    const res = await ssh.rsync(args);
    if (res.code !== 0) {
      throw new Error(`reverse rsync failed (${res.code}): ${res.stderr}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

interface ReverseTarParams {
  remoteRoot: string;
  localRoot: string;
}

async function tarReverse(ssh: SshClient, p: ReverseTarParams): Promise<void> {
  const { spawn } = await import("node:child_process");
  mkdirSync(p.localRoot, { recursive: true });

  // `ssh <remote> 'tar -C <root> -cz .'` | `tar -xz -C <local>`
  const configPath = await ssh.ensureConfigPath();
  return await new Promise<void>((resolve, reject) => {
    const remoteCmd = `tar -C ${shellEscape(p.remoteRoot)} -cz .`;
    const sshProc = spawn(
      "ssh",
      ["-F", configPath, ssh.hostAlias, remoteCmd],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const tarProc = spawn("tar", ["-xz", "-C", p.localRoot], {
      stdio: ["pipe", "inherit", "pipe"],
    });
    let sshErr = "";
    let tarErr = "";
    sshProc.stderr?.on("data", (d) => (sshErr += d.toString()));
    tarProc.stderr?.on("data", (d) => (tarErr += d.toString()));
    sshProc.stdout?.pipe(tarProc.stdin!);
    let sshCode: number | null = null;
    let tarCode: number | null = null;
    const finish = () => {
      if (sshCode == null || tarCode == null) return;
      if (sshCode !== 0 || tarCode !== 0) {
        reject(
          new Error(
            `reverse tar|ssh failed (ssh=${sshCode}, tar=${tarCode}): ${sshErr} ${tarErr}`,
          ),
        );
      } else {
        resolve();
      }
    };
    sshProc.on("close", (c) => {
      sshCode = c ?? -1;
      finish();
    });
    tarProc.on("close", (c) => {
      tarCode = c ?? -1;
      finish();
    });
    sshProc.on("error", reject);
    tarProc.on("error", reject);
  });
}

/**
 * SDK fallback — the sandbox's `executeCommand` drives a `find` to
 * enumerate files, `fs.downloadFile` pulls each one. Slow and does not
 * scale, but it exists so the plugin still functions on Daytona grants
 * that can't mount a local `ssh`.
 */
async function pullViaSdk(
  sandbox: SandboxInstance,
  remoteRoot: string,
  localRoot: string,
  rules: ReturnType<typeof buildFilterRules>,
): Promise<void> {
  mkdirSync(localRoot, { recursive: true });

  // Use -print0 so newlines in filenames don't split; then split on \0.
  const cmd = `cd ${shellEscape(remoteRoot)} && find . -type f -print0`;
  const res = await sandbox.process.executeCommand(`sh -c ${shellEscape(cmd)}`);
  if (res.exitCode !== 0 || !res.result) return;
  const rels = res.result
    .split("\0")
    .map((s) => s.replace(/^\.\//, "").trim())
    .filter(Boolean)
    .filter((p) => rules.shouldInclude(p));

  for (const rel of rels) {
    const remotePath = posix.join(remoteRoot, rel);
    try {
      const buf = await sandbox.fs.downloadFile(remotePath);
      const local = join(localRoot, rel);
      mkdirSync(join(local, ".."), { recursive: true });
      await writeFile(local, buf);
    } catch {
      // Skip files that vanish or fail to download mid-sync.
    }
  }
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
