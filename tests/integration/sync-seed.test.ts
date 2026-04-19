import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { makeTmpDir, writeFiles, gitInit, gitCommitAll } from "../fixtures/tmp-cwd.js";
import { seedCode } from "../../src/sync/index.js";

describe("sync/seedCode (SDK transport fallback path)", () => {
  let provider: FakeSandboxProvider;
  let cwd: ReturnType<typeof makeTmpDir>;

  beforeEach(() => {
    provider = new FakeSandboxProvider();
    cwd = makeTmpDir();
  });
  afterEach(async () => {
    await provider.shutdown();
    cwd.cleanup();
  });

  it("rsync-strategy: uploads full cwd (no git remote)", async () => {
    writeFiles(cwd.path, {
      "src/app.ts": "export const a = 1;",
      "README.md": "# no git here",
      "node_modules/lodash/index.js": "// should not ship",
      ".env.example": "FOO=bar",
      ".env": "SECRET=xxx",
    });

    const sandbox = await provider.create({});
    await seedCode({
      cwd: cwd.path,
      sandbox,
      strategy: "rsync",
      gitOrigin: null,
      ignore: { extraIgnore: [], forceSync: [] },
      remoteRoot: "/workspace",
      // Force SDK transport in tests.
      transport: "sdk",
    });

    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
    const paths = [...snap.files.keys()];
    expect(paths.some((p) => p.endsWith("/workspace/src/app.ts"))).toBe(true);
    expect(paths.some((p) => p.endsWith("/workspace/README.md"))).toBe(true);
    expect(paths.some((p) => p.endsWith("/workspace/.env.example"))).toBe(true);
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(paths.some((p) => p.endsWith("/workspace/.env"))).toBe(false);
  });

  it("git-strategy: clones origin then overlays diff", async () => {
    writeFiles(cwd.path, { "src/app.ts": "export const a = 1;" });
    gitInit(cwd.path, "https://example.com/repo.git");
    gitCommitAll(cwd.path);
    // Local modification (uncommitted).
    writeFiles(cwd.path, { "src/app.ts": "export const a = 2;", "new-file.txt": "fresh" });

    const sandbox = await provider.create({});
    await seedCode({
      cwd: cwd.path,
      sandbox,
      strategy: "git",
      gitOrigin: "https://example.com/repo.git",
      ignore: { extraIgnore: [], forceSync: [] },
      remoteRoot: "/workspace",
      transport: "sdk",
    });

    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
    // Must have initiated a clone (FakeSandbox writes .git/cloned-from).
    expect(snap.files.get("/workspace/.git/cloned-from")?.toString()).toMatch(
      /https:\/\/example.com\/repo.git/,
    );
    // Must have overlaid the diff (modified + untracked files).
    const paths = [...snap.files.keys()];
    expect(paths.some((p) => p.endsWith("/workspace/src/app.ts"))).toBe(true);
    expect(paths.some((p) => p.endsWith("/workspace/new-file.txt"))).toBe(true);
  });

  it("forceSync overrides default node_modules ignore", async () => {
    writeFiles(cwd.path, {
      "node_modules/patched-pkg/index.js": "// patched",
      "node_modules/other-pkg/index.js": "// normal",
    });
    const sandbox = await provider.create({});
    await seedCode({
      cwd: cwd.path,
      sandbox,
      strategy: "rsync",
      gitOrigin: null,
      ignore: { extraIgnore: [], forceSync: ["node_modules/patched-pkg/"] },
      remoteRoot: "/workspace",
      transport: "sdk",
    });

    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
    const paths = [...snap.files.keys()];
    expect(paths.some((p) => p.endsWith("node_modules/patched-pkg/index.js"))).toBe(true);
    expect(paths.some((p) => p.endsWith("node_modules/other-pkg/index.js"))).toBe(false);
  });
});
