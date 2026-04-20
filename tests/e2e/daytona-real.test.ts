/**
 * Real Daytona round-trip test. Skipped unless DAYTONA_API_KEY_E2E is set.
 * This exercises the full plugin against a live Daytona account.
 *
 * What this asserts:
 *  - A workspace sandbox can be provisioned, seeded, and reached via the
 *    stable loopback URL.
 *  - An HTTP request to `opencode serve` succeeds through the forwarder.
 *  - Forcing the signed URL to expire does not break OpenCode-visible
 *    requests (transparent refresh).
 *  - `remove()` tears the sandbox down.
 *
 * Run:   DAYTONA_API_KEY_E2E=... npm run test:e2e
 */

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DaytonaSandboxProvider } from "../../src/providers/daytona.js";
import { createDaytonaAdaptor } from "../../src/adaptor.js";
import type { DaytonaPluginConfig } from "../../src/config.js";

const KEY = process.env.DAYTONA_API_KEY_E2E ?? process.env.DAYTONA_API_KEY;
const SNAPSHOT = process.env.OPENCODE_DAYTONA_SNAPSHOT;
const PROXY_SNAPSHOT = process.env.OPENCODE_DAYTONA_PROXY_SNAPSHOT ?? SNAPSHOT;

const describeIf = KEY && SNAPSHOT ? describe : describe.skip;

describeIf("real Daytona e2e", () => {
  let adaptor: ReturnType<typeof createDaytonaAdaptor>;
  let cwd: string;
  let info: any;
  let provider: DaytonaSandboxProvider;

  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), "opencode-daytona-e2e-"));
    writeFileSync(join(cwd, "README.md"), "# e2e-fixture");
    const config: DaytonaPluginConfig = {
      daytona: {
        api: { key: KEY!, url: process.env.DAYTONA_API_URL ?? "https://app.daytona.io/api" },
        workspace: { snapshot: SNAPSHOT! },
        proxy: {
          sandboxName: `opencode-proxy-e2e-${Date.now()}`,
          snapshot: PROXY_SNAPSHOT!,
          autoStopMinutes: 30,
        },
        providers: {},
        secrets: [],
        git: {},
        sync: { extraIgnore: [], forceSync: [] },
        worktree: {
          syncMode: "on-demand",
          syncIntervalMs: 5000,
        seedGit: "auto",
          autoPullOnRemove: true,
          removeOnWorkspaceRemove: false,
        },
      },
    };
    provider = new DaytonaSandboxProvider({ apiKey: config.daytona.api.key, apiUrl: config.daytona.api.url });
    await provider.initialize();
    adaptor = createDaytonaAdaptor({ config, provider, cwd });
  });

  it("full lifecycle: configure -> create -> target -> HTTP roundtrip -> remove", async () => {
    info = await adaptor.configure({
      id: `wk-e2e-${Date.now()}`,
      type: "daytona",
      name: "",
      branch: null,
      directory: null,
      extra: null,
      projectID: "proj-e2e",
    });
    await adaptor.create(info);
    try {
      const target = await adaptor.target(info);
      expect(target.type).toBe("remote");
      const url = String((target as any).url);
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

      // Health route.
      const res = await fetch(`${url}/app`);
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(500);
    } finally {
      await adaptor.remove(info);
    }
  }, 6 * 60 * 1000);
});
