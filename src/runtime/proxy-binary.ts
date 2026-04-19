/**
 * Resolve a usable path to the `opencode-daytona-proxy` binary inside a
 * sandbox. Shared between `ProxyManager` (shared proxy sandbox) and
 * `startLocalProxy` (per-workspace tunnel client).
 *
 * Order:
 *   1. If `/usr/local/bin/opencode-daytona-proxy` exists AND its sha256
 *      matches the binary bundled with this plugin version, reuse it.
 *      This is the pre-baked path from `images/proxy/Dockerfile` and
 *      `images/workspace/Dockerfile`. Re-using saves a ~6MB SDK upload
 *      per provision, but only when versions actually match — snapshots
 *      baked before a plugin update would otherwise silently run a
 *      different binary than the TS/Rust source the plugin ships,
 *      causing subtle wire-protocol mismatches (e.g. CONNECT-first
 *      framing regressions).
 *   2. Otherwise upload the matching arch's musl binary from the npm
 *      package's `bin/` directory to `~/.opencode-daytona/proxy` and
 *      `chmod +x` it.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { SandboxInstance } from "../providers/types.js";

export const PREBAKED_BIN = "/usr/local/bin/opencode-daytona-proxy";

type ArchKey = "linux-amd64" | "linux-arm64";

export async function resolveProxyBinary(sandbox: SandboxInstance): Promise<string> {
  const arch = await sandbox.process.executeCommand("uname -m");
  const machine = (arch.result || "").trim();
  const key = machineToKey(machine);
  const localPath = packageBinaryPath(key);
  const buf = await readFile(localPath);
  const bundledSha = sha256Hex(buf);

  // Probe the pre-baked binary: is it present, and does it match the
  // version this plugin ships? If sha256sum isn't available in the
  // snapshot (empty probe output) we treat the pre-baked copy as
  // untrusted and fall through to upload — safer than running a
  // possibly-wrong binary.
  const probe = await sandbox.process.executeCommand(
    `sh -c 'test -x ${PREBAKED_BIN} && sha256sum ${PREBAKED_BIN} 2>/dev/null | cut -d" " -f1 || true'`,
  );
  const preSha = (probe.result || "").trim();
  if (preSha && preSha === bundledSha) return PREBAKED_BIN;

  // Resolve the user's writable home dynamically — different Daytona
  // snapshots run as different users (`daytona`, `node`, `root`, …). Fall
  // back to `/tmp` if $HOME is undefined or unwritable.
  const userDir = await resolveUserDir(sandbox);
  const userBinDir = `${userDir}/.opencode-daytona`;
  const userBin = `${userBinDir}/proxy`;

  // Reuse an existing upload if present and the right size. Overwriting
  // a running executable is rejected by Linux ("text file busy") and the
  // binary doesn't change between same-version runs, so this is both
  // correct and cheaper than re-uploading on every re-provision.
  const existing = await sandbox.process.executeCommand(
    `sh -c 'if [ -x ${userBin} ]; then wc -c < ${userBin}; else echo MISSING; fi'`,
  );
  if (existing.result?.trim() === String(buf.length)) {
    return userBin;
  }

  await sandbox.process.executeCommand(`mkdir -p ${userBinDir}`);
  // If a stale copy exists that's the wrong size, try to move it aside
  // first so the upload doesn't hit "text file busy" on the running
  // binary. Running process keeps its open fd; the on-disk path is free.
  await sandbox.process.executeCommand(
    `sh -c 'test -e ${userBin} && mv -f ${userBin} ${userBin}.old 2>/dev/null || true'`,
  );
  await sandbox.fs.uploadFile(buf, userBin);
  await sandbox.process.executeCommand(`chmod +x ${userBin}`);
  return userBin;
}

async function resolveUserDir(sandbox: SandboxInstance): Promise<string> {
  const r = await sandbox.process.executeCommand(
    `sh -c 'd="$HOME"; [ -n "$d" ] && [ -w "$d" ] && echo "$d" || echo /tmp'`,
  );
  const dir = (r.result || "").trim();
  return dir || "/tmp";
}

function machineToKey(machine: string): ArchKey {
  const m = machine.toLowerCase();
  if (m === "x86_64" || m === "amd64") return "linux-amd64";
  if (m === "aarch64" || m === "arm64") return "linux-arm64";
  throw new Error(`unsupported sandbox arch: ${machine}`);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function packageBinaryPath(key: ArchKey): string {
  // When bundled via `npm publish` the binaries sit in `<pkg-root>/bin/`.
  // `dist/runtime/proxy-binary.js` → `../../bin/…` resolves there whether
  // the package is installed as a dep or run out of the source tree.
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "bin", `opencode-daytona-proxy-${key}`);
}
