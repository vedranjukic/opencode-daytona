/**
 * SSH-based upload transports.
 *
 * Strategy chain (selected by caller; `seedCode` in `./index.ts` picks
 * automatically based on detectCapabilities() plus the `transport` knob):
 *
 *   1. `rsync` over ssh — delta + compression; recommended.
 *   2. `tar | ssh`      — when rsync is missing but ssh works.
 *   3. (SDK fallback)   — implemented in `./index.ts#uploadViaSdk`.
 *
 * All functions here expect the SshClient to be already warmed up.
 */

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SshClient } from "../ssh/client.js";

export interface RsyncUploadParams {
  /** Local directory to upload. */
  localRoot: string;
  /** Remote path root inside the sandbox. */
  remoteRoot: string;
  /** rsync filter file body (see IgnoreRules#toRsyncFilter). */
  filterBody: string;
  /** Optional restrict-to list; passed via --files-from. */
  filesFrom?: string[];
}

export async function rsyncOverSsh(ssh: SshClient, p: RsyncUploadParams): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "opencode-daytona-rsync-"));
  try {
    const filterPath = join(tmp, "filter");
    writeFileSync(filterPath, p.filterBody);

    // `--partial` + `--partial-dir`: resume a large file's transfer on
    //   the next run instead of deleting the half-written file. The
    //   companion pull-back rsync uses the same flags so both
    //   directions are interruption-safe (important if the host sleeps
    //   or drops connection mid-seed of a big repo).
    // `--timeout=60`: bail fast on a stalled connection; the caller's
    //   retry / next-tick logic takes over.
    const args = [
      "-aHAX",
      "--partial",
      "--partial-dir=.opencode-partial",
      "--timeout=60",
      "--delete-excluded",
      "--compress-level=1",
      `--filter=. ${filterPath}`,
    ];
    if (p.filesFrom) {
      const listPath = join(tmp, "files-from");
      writeFileSync(listPath, p.filesFrom.join("\n") + "\n");
      args.push(`--files-from=${listPath}`);
    }

    // Ensure remote root exists.
    await ssh.exec(`mkdir -p ${shellEscape(p.remoteRoot)}`);

    const trailing = p.localRoot.endsWith("/") ? p.localRoot : p.localRoot + "/";
    args.push(trailing, `${ssh.hostAlias}:${p.remoteRoot}/`);

    const res = await ssh.rsync(args);
    if (res.code !== 0) {
      throw new Error(`rsync failed (${res.code}): ${res.stderr}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface TarSshUploadParams {
  localRoot: string;
  remoteRoot: string;
  filesFrom: string[];
}

export async function tarPipeOverSsh(
  ssh: SshClient,
  p: TarSshUploadParams,
): Promise<void> {
  const { spawn } = await import("node:child_process");
  const tmp = mkdtempSync(join(tmpdir(), "opencode-daytona-tar-"));
  try {
    const listPath = join(tmp, "files");
    writeFileSync(listPath, p.filesFrom.join("\n") + "\n");

    await ssh.exec(`mkdir -p ${shellEscape(p.remoteRoot)}`);
    const tarProc = spawn(
      "tar",
      ["-C", p.localRoot, "--files-from", listPath, "-cz", "."],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const res = await ssh.pipeIn(
      `tar -xzf - -C ${shellEscape(p.remoteRoot)}`,
      tarProc.stdout!,
    );
    if (res.code !== 0) {
      throw new Error(`tar|ssh upload failed (${res.code}): ${res.stderr}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
