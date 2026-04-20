import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { FakeSandboxProvider } from "../fixtures/fake-sandbox.js";
import { makeTmpDir, writeFiles } from "../fixtures/tmp-cwd.js";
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

  it("uploads every file under sourceRoot, filtered by ignore rules", async () => {
    writeFiles(cwd.path, {
      "src/app.ts": "export const a = 1;",
      "README.md": "# no git here",
      "node_modules/lodash/index.js": "// should not ship",
      ".env.example": "FOO=bar",
      ".env": "SECRET=xxx",
    });

    const sandbox = await provider.create({});
    await seedCode({
      sourceRoot: cwd.path,
      sandbox,
      ignore: { extraIgnore: [], forceSync: [] },
      remoteRoot: "/workspace",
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

  it("worktree-style seeding ships HEAD + dirty overlay from a worktree dir", async () => {
    // Seeding no longer knows about git: the adaptor feeds it a
    // pre-populated worktree directory as `sourceRoot`. For this test
    // we just construct one by hand so the seeding layer can be
    // exercised in isolation.
    writeFiles(cwd.path, {
      "src/app.ts": "export const a = 2;",     // "committed, then modified"
      "new-file.txt": "fresh",                  // "untracked"
    });

    const sandbox = await provider.create({});
    await seedCode({
      sourceRoot: cwd.path,
      sandbox,
      ignore: { extraIgnore: [], forceSync: [] },
      remoteRoot: "/workspace",
      transport: "sdk",
    });

    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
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
      sourceRoot: cwd.path,
      sandbox,
      ignore: { extraIgnore: [], forceSync: ["node_modules/patched-pkg/"] },
      remoteRoot: "/workspace",
      transport: "sdk",
    });

    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
    const paths = [...snap.files.keys()];
    expect(paths.some((p) => p.endsWith("node_modules/patched-pkg/index.js"))).toBe(true);
    expect(paths.some((p) => p.endsWith("node_modules/other-pkg/index.js"))).toBe(false);
  });

  it("does not call the sandbox's git.clone helper", async () => {
    // Regression: the old "git strategy" path invoked sandbox.git.clone;
    // the unified refactor must not (the worktree is now the source of
    // truth on the host). FakeSandbox writes a marker file when clone
    // runs, so asserting its absence is enough.
    writeFiles(cwd.path, { "src/app.ts": "export const a = 1;" });
    const sandbox = await provider.create({});
    await seedCode({
      sourceRoot: cwd.path,
      sandbox,
      ignore: { extraIgnore: [], forceSync: [] },
      remoteRoot: "/workspace",
      transport: "sdk",
    });
    const snap = (sandbox as any).snap as import("../fixtures/fake-sandbox.js").FakeSandboxSnapshot;
    expect(snap.files.get("/workspace/.git/cloned-from")).toBeUndefined();
  });
});
