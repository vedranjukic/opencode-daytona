import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { makeTmpDir } from "../fixtures/tmp-cwd.js";
import { pullOnce } from "../../src/sync/pull-back.js";

// The SDK fallback pulls files by shelling out to `find` and then
// `fs.downloadFile`-ing each entry. The FakeSandbox's executeCommand
// stub doesn't model `find` out of the box, so we plug in a custom
// handler per test.
function installFindStub(
  sandbox: any,
  files: Record<string, string>,
): void {
  const origExec = sandbox.process.executeCommand;
  sandbox.process.executeCommand = async (command: string) => {
    if (/find \. -type f/.test(command)) {
      return {
        result: Object.keys(files)
          .map((k) => `./${k}`)
          .join("\0"),
        exitCode: 0,
      };
    }
    return origExec(command);
  };
  for (const [rel, content] of Object.entries(files)) {
    sandbox.snap.files.set(join("/workspace", rel), Buffer.from(content));
  }
}

describe("sync/pullOnce (SDK fallback)", () => {
  let provider: FakeSandboxProvider;
  let local: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    provider = new FakeSandboxProvider();
    local = makeTmpDir("opencode-daytona-pullback-");
  });

  afterEach(async () => {
    await provider.shutdown();
    local.cleanup();
  });

  it("downloads the sandbox's filtered tree into the local worktree", async () => {
    const sandbox = await provider.create({});
    installFindStub(sandbox, {
      "src/app.ts": "after agent edit",
      "README.md": "# edited",
      "node_modules/bad/index.js": "// should be ignored",
      ".env": "SECRET=x",
    });

    await pullOnce({
      sandbox,
      remoteRoot: "/workspace",
      worktreeDirectory: local.path,
      ignore: { extraIgnore: [], forceSync: [] },
      transport: "sdk",
    });

    expect(readFileSync(join(local.path, "src/app.ts"), "utf8")).toBe(
      "after agent edit",
    );
    expect(readFileSync(join(local.path, "README.md"), "utf8")).toBe("# edited");
    expect(existsSync(join(local.path, "node_modules"))).toBe(false);
    expect(existsSync(join(local.path, ".env"))).toBe(false);
  });

  it("is idempotent — calling pullOnce twice yields the same result", async () => {
    const sandbox = await provider.create({});
    installFindStub(sandbox, { "src/app.ts": "v1" });

    await pullOnce({
      sandbox,
      remoteRoot: "/workspace",
      worktreeDirectory: local.path,
      ignore: { extraIgnore: [], forceSync: [] },
      transport: "sdk",
    });

    await pullOnce({
      sandbox,
      remoteRoot: "/workspace",
      worktreeDirectory: local.path,
      ignore: { extraIgnore: [], forceSync: [] },
      transport: "sdk",
    });

    expect(readFileSync(join(local.path, "src/app.ts"), "utf8")).toBe("v1");
  });

  it("does not delete local files absent from the sandbox (union merge)", async () => {
    const sandbox = await provider.create({});
    installFindStub(sandbox, { "src/app.ts": "from sandbox" });

    // Pre-seed the worktree with a file the sandbox doesn't know about —
    // e.g. something the user added locally mid-session. pullOnce must
    // preserve it.
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(local.path, "src"), { recursive: true });
    writeFileSync(join(local.path, "src/local-only.ts"), "host side");

    await pullOnce({
      sandbox,
      remoteRoot: "/workspace",
      worktreeDirectory: local.path,
      ignore: { extraIgnore: [], forceSync: [] },
      transport: "sdk",
    });

    expect(readFileSync(join(local.path, "src/local-only.ts"), "utf8")).toBe(
      "host side",
    );
    expect(readFileSync(join(local.path, "src/app.ts"), "utf8")).toBe(
      "from sandbox",
    );
  });
});
