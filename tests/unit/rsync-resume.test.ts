import { describe, it, expect } from "vitest";
import { rsyncOverSsh } from "../../src/sync/ssh-upload.js";
import { pullOnce } from "../../src/sync/pull-back.js";
import type { SshClient } from "../../src/ssh/client.js";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { makeTmpDir } from "../fixtures/tmp-cwd.js";

// Minimal stub of the SshClient surface that `rsyncOverSsh` /
// `rsyncReverse` touch. Records the argv handed to `ssh.rsync(...)`
// so tests can assert on the flags without spinning up real ssh.
function makeSpyClient(): {
  ssh: SshClient;
  capturedArgs: string[][];
} {
  const capturedArgs: string[][] = [];
  const ssh = {
    hostAlias: "daytona-fake",
    async ensureConfigPath() {
      return "/tmp/fake-ssh-config";
    },
    async exec() {
      return { stdout: "", stderr: "", code: 0 };
    },
    async rsync(args: string[]) {
      capturedArgs.push(args);
      return { stdout: "", stderr: "", code: 0 };
    },
  } as unknown as SshClient;
  return { ssh, capturedArgs };
}

describe("rsync resume flags", () => {
  it("seeding push uses --partial + --partial-dir + --timeout so interruption doesn't restart from 0", async () => {
    const { ssh, capturedArgs } = makeSpyClient();
    await rsyncOverSsh(ssh, {
      localRoot: "/host/src",
      remoteRoot: "/workspace",
      filterBody: "- .git/\n",
      filesFrom: ["a.ts", "b.ts"],
    });
    expect(capturedArgs).toHaveLength(1);
    const args = capturedArgs[0];
    expect(args).toContain("--partial");
    expect(args).toContain("--partial-dir=.opencode-partial");
    expect(args).toContain("--timeout=60");
  });

  it("reverse pull uses --partial + --partial-dir + --timeout so large sandbox artifacts resume cleanly", async () => {
    const { ssh, capturedArgs } = makeSpyClient();
    const provider = new FakeSandboxProvider();
    const local = makeTmpDir("opencode-daytona-rrr-");
    try {
      const sandbox = await provider.create({});
      await pullOnce({
        sandbox,
        remoteRoot: "/workspace",
        worktreeDirectory: local.path,
        ignore: { extraIgnore: [], forceSync: [] },
        transport: "rsync-ssh",
        ssh,
      });
      expect(capturedArgs).toHaveLength(1);
      const args = capturedArgs[0];
      expect(args).toContain("--partial");
      expect(args).toContain("--partial-dir=.opencode-partial");
      expect(args).toContain("--timeout=60");
    } finally {
      await provider.shutdown();
      local.cleanup();
    }
  });
});

describe("ignore rules protect the rsync staging directory", () => {
  it("built-in ignores hide .opencode-partial/ from both directions", async () => {
    const { buildFilterRules } = await import("../../src/sync/ignore.js");
    const rules = buildFilterRules({ extraIgnore: [], forceSync: [] });
    expect(rules.shouldInclude(".opencode-partial/half-file.bin")).toBe(false);
    expect(rules.shouldInclude("src/.opencode-partial/nested")).toBe(false);
    // Sanity: a normal file is still included.
    expect(rules.shouldInclude("src/app.ts")).toBe(true);
  });
});
