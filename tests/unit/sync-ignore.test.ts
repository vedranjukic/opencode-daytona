import { describe, it, expect } from "vitest";
import { buildFilterRules, shouldInclude } from "../../src/sync/ignore.js";

describe("sync/ignore", () => {
  it("excludes common language directories by default", () => {
    const rules = buildFilterRules({ extraIgnore: [], forceSync: [] });
    expect(shouldInclude("node_modules/foo/index.js", rules)).toBe(false);
    expect(shouldInclude(".git/config", rules)).toBe(false);
    expect(shouldInclude("dist/app.js", rules)).toBe(false);
    expect(shouldInclude("target/debug/x", rules)).toBe(false);
    expect(shouldInclude(".venv/lib/python3/site.py", rules)).toBe(false);
    expect(shouldInclude("__pycache__/a.pyc", rules)).toBe(false);
  });

  it("always includes .env.example but excludes other .env* files", () => {
    const rules = buildFilterRules({ extraIgnore: [], forceSync: [] });
    expect(shouldInclude(".env", rules)).toBe(false);
    expect(shouldInclude(".env.local", rules)).toBe(false);
    expect(shouldInclude(".env.example", rules)).toBe(true);
  });

  it("respects extraIgnore", () => {
    const rules = buildFilterRules({
      extraIgnore: ["coverage/", "logs/"],
      forceSync: [],
    });
    expect(shouldInclude("coverage/report.html", rules)).toBe(false);
    expect(shouldInclude("logs/server.log", rules)).toBe(false);
  });

  it("forceSync overrides default ignores (e.g. patched node_modules)", () => {
    const rules = buildFilterRules({
      extraIgnore: [],
      forceSync: ["node_modules/patched-pkg/"],
    });
    expect(shouldInclude("node_modules/other-pkg/index.js", rules)).toBe(false);
    expect(shouldInclude("node_modules/patched-pkg/index.js", rules)).toBe(true);
    expect(shouldInclude("node_modules/patched-pkg/lib/a.js", rules)).toBe(true);
  });

  it("forceSync overrides extraIgnore", () => {
    const rules = buildFilterRules({
      extraIgnore: ["coverage/"],
      forceSync: ["coverage/summary.json"],
    });
    expect(shouldInclude("coverage/lcov.info", rules)).toBe(false);
    expect(shouldInclude("coverage/summary.json", rules)).toBe(true);
  });

  it("emits rsync-compatible filter lines in precedence order", () => {
    const rules = buildFilterRules({
      extraIgnore: ["coverage/"],
      forceSync: ["node_modules/patched/"],
    });
    const rsync = rules.toRsyncFilter();
    // Negated forceSync must appear BEFORE the ignore for node_modules.
    const idxForce = rsync.indexOf("+ node_modules/patched/");
    const idxIgnoreModules = rsync.indexOf("- node_modules/");
    expect(idxForce).toBeGreaterThanOrEqual(0);
    expect(idxIgnoreModules).toBeGreaterThanOrEqual(0);
    expect(idxForce).toBeLessThan(idxIgnoreModules);
  });
});
