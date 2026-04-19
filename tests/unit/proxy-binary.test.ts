import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PREBAKED_BIN, resolveProxyBinary } from "../../src/runtime/proxy-binary.js";
import type {
  SandboxInstance,
  SandboxFileSystem,
  SandboxProcess,
  SandboxGit,
  ExecuteCommandResult,
  PreviewInfo,
  SshAccessInfo,
} from "../../src/providers/types.js";

/**
 * Compute the sha256 hex digest of the binary bundled under `bin/` for
 * linux-amd64 so tests that want to simulate "pre-baked matches bundled"
 * can hand the same hash back to the resolver.
 */
function bundledAmd64Sha(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const p = resolve(here, "..", "..", "bin", "opencode-daytona-proxy-linux-amd64");
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

interface FakeOpts {
  /**
   * When set, any command containing `sha256sum .* opencode-daytona-proxy`
   * echoes this value. Empty string simulates a snapshot without
   * sha256sum installed.
   */
  prebakedSha?: string;
  /**
   * Whether `test -x /usr/local/bin/opencode-daytona-proxy` in the probe
   * shell succeeds. Defaults to true.
   */
  prebakedPresent?: boolean;
  /** Size returned by `wc -c < ${userBin}`; defaults to "MISSING". */
  userBinSize?: string | "MISSING";
}

function makeFakeSandbox(opts: FakeOpts = {}): SandboxInstance & {
  execLog: string[];
  files: Map<string, Buffer>;
} {
  const execLog: string[] = [];
  const files = new Map<string, Buffer>();

  const process: SandboxProcess = {
    executeCommand: async (command: string): Promise<ExecuteCommandResult> => {
      execLog.push(command);
      if (/\buname -m\b/.test(command)) {
        return { result: "x86_64\n", exitCode: 0 };
      }
      // sha256sum probe — only "sees" PREBAKED_BIN when both present &
      // sha256sum available in the simulated image.
      if (command.includes("sha256sum") && command.includes(PREBAKED_BIN)) {
        if (opts.prebakedPresent === false) return { result: "", exitCode: 0 };
        return { result: (opts.prebakedSha ?? "") + "\n", exitCode: 0 };
      }
      // resolveUserDir
      if (/\$HOME/.test(command)) {
        return { result: "/tmp\n", exitCode: 0 };
      }
      // existing userBin probe (test -x … wc -c …)
      if (command.includes(".opencode-daytona/proxy") && command.includes("wc -c")) {
        return { result: (opts.userBinSize ?? "MISSING") + "\n", exitCode: 0 };
      }
      return { result: "", exitCode: 0 };
    },
    createSession: async () => {},
    executeSessionCommand: async () => ({ result: "", exitCode: 0 }),
  };

  const fs: SandboxFileSystem = {
    uploadFile: async (content: Buffer, remotePath: string) => {
      files.set(remotePath, content);
    },
    downloadFile: async (p: string) => {
      const f = files.get(p);
      if (!f) throw new Error(`missing ${p}`);
      return f;
    },
    createFolder: async () => {},
  };

  const git: SandboxGit = { clone: async () => {} };

  return {
    id: "fake",
    get state() {
      return "started" as const;
    },
    set state(_v) {},
    start: async () => {},
    stop: async () => {},
    delete: async () => {},
    refreshState: async () => {},
    fs,
    process,
    git,
    getPreviewLink: async (): Promise<PreviewInfo> => ({ url: "", token: "" }),
    getSignedPreviewUrl: async (): Promise<PreviewInfo> => ({ url: "", token: "" }),
    createSshAccess: async (): Promise<SshAccessInfo> => ({
      sshCommand: "",
      expiresAt: "",
    }),
    execLog,
    files,
  } as SandboxInstance & { execLog: string[]; files: Map<string, Buffer> };
}

describe("runtime/proxy-binary/resolveProxyBinary", () => {
  it("reuses the pre-baked binary when its sha256 matches the bundled one", async () => {
    const sha = bundledAmd64Sha();
    const sbx = makeFakeSandbox({ prebakedSha: sha });
    const path = await resolveProxyBinary(sbx);
    expect(path).toBe(PREBAKED_BIN);
    // No upload should have happened.
    expect([...sbx.files.keys()].some((k) => k.endsWith("/.opencode-daytona/proxy"))).toBe(false);
  });

  it("falls back to upload when the pre-baked binary sha differs (stale snapshot)", async () => {
    const sbx = makeFakeSandbox({ prebakedSha: "deadbeef".repeat(8) });
    const path = await resolveProxyBinary(sbx);
    expect(path).toMatch(/\.opencode-daytona\/proxy$/);
    // The bundled binary got uploaded to the user-writable path.
    expect(sbx.files.has(path)).toBe(true);
    expect(sbx.files.get(path)!.length).toBeGreaterThan(0);
  });

  it("falls back to upload when the snapshot has no sha256sum (empty probe)", async () => {
    const sbx = makeFakeSandbox({ prebakedSha: "" });
    const path = await resolveProxyBinary(sbx);
    expect(path).toMatch(/\.opencode-daytona\/proxy$/);
    expect(sbx.files.has(path)).toBe(true);
  });

  it("falls back to upload when the pre-baked binary is missing entirely", async () => {
    const sbx = makeFakeSandbox({ prebakedPresent: false });
    const path = await resolveProxyBinary(sbx);
    expect(path).toMatch(/\.opencode-daytona\/proxy$/);
    expect(sbx.files.has(path)).toBe(true);
  });
});
