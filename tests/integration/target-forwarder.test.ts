import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WebSocket } from "ws";
import { startFakeOpenCodeServe, type FakeOpenCodeServe } from "../fixtures/fake-opencode-serve.js";
import { LocalForwarder } from "../../src/target/local-forwarder.js";
import { SignedUrlCache } from "../../src/target/signed-url-cache.js";

describe("target/local-forwarder", () => {
  let upstream: FakeOpenCodeServe;
  let upstream2: FakeOpenCodeServe;
  let forwarder: LocalForwarder;

  beforeEach(async () => {
    upstream = await startFakeOpenCodeServe();
  });

  afterEach(async () => {
    await forwarder?.stop();
    await upstream?.close();
    await upstream2?.close();
  });

  it("proxies a basic GET to the current signed URL", async () => {
    const cache = new SignedUrlCache({
      sign: async () => ({ url: upstream.baseUrl, expiresAt: Date.now() + 60_000 }),
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    forwarder = await LocalForwarder.start({ urlCache: cache });

    const res = await fetch(`${forwarder.url}/echo/hi?q=1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.path).toBe("/echo/hi");
    expect(body.query.q).toBe("1");
  });

  it("re-signs the URL and retries once when upstream returns 403", async () => {
    let callCount = 0;
    upstream2 = await startFakeOpenCodeServe();
    const cache = new SignedUrlCache({
      sign: async () => {
        callCount += 1;
        // First sign -> upstream that will return 403.
        // Second sign -> a fresh, healthy upstream.
        const active = callCount === 1 ? upstream : upstream2;
        if (callCount === 1) upstream.setExpired(true);
        return { url: active.baseUrl, expiresAt: Date.now() + 60_000 };
      },
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    forwarder = await LocalForwarder.start({ urlCache: cache });

    const res = await fetch(`${forwarder.url}/echo/retry`);
    expect(res.status).toBe(200);
    expect(callCount).toBe(2);
  });

  it("passes through a 403 that persists after one retry", async () => {
    const cache = new SignedUrlCache({
      sign: async () => {
        upstream.setExpired(true);
        return { url: upstream.baseUrl, expiresAt: Date.now() + 60_000 };
      },
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    forwarder = await LocalForwarder.start({ urlCache: cache });

    const res = await fetch(`${forwarder.url}/echo/x`);
    expect(res.status).toBe(403);
  });

  it("streams SSE bodies", async () => {
    const cache = new SignedUrlCache({
      sign: async () => ({ url: upstream.baseUrl, expiresAt: Date.now() + 60_000 }),
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    forwarder = await LocalForwarder.start({ urlCache: cache });

    const res = await fetch(`${forwarder.url}/sse`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    expect(chunk).toMatch(/^data: \d+/);
    await reader.cancel();
  });

  it("proxies WebSocket upgrades and echoes frames", async () => {
    const cache = new SignedUrlCache({
      sign: async () => ({ url: upstream.baseUrl, expiresAt: Date.now() + 60_000 }),
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    forwarder = await LocalForwarder.start({ urlCache: cache });

    const wsUrl = forwarder.url.replace("http://", "ws://") + "/ws";
    const ws = new WebSocket(wsUrl);
    const msg = await new Promise<string>((resolve, reject) => {
      ws.once("open", () => ws.send("hello"));
      ws.once("message", (d) => resolve(d.toString()));
      ws.once("error", reject);
    });
    expect(msg).toBe("hello");
    ws.close();
  });

  it("TargetManager hands out a stable URL for the same workspace id", async () => {
    const { TargetManager } = await import("../../src/target/index.js");
    const cache = new SignedUrlCache({
      sign: async () => ({ url: upstream.baseUrl, expiresAt: Date.now() + 60_000 }),
      ttlSecs: 60,
      refreshSkewSecs: 5,
    });
    const mgr = new TargetManager();
    try {
      const a = await mgr.forWorkspace("wk-1", () => cache);
      const b = await mgr.forWorkspace("wk-1", () => cache);
      expect(a).toBe(b);
      await mgr.stop("wk-1");
    } finally {
      await mgr.shutdown();
    }
  });
});
