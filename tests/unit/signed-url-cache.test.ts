import { describe, it, expect, vi } from "vitest";
import { SignedUrlCache } from "../../src/target/signed-url-cache.js";

function fakeSignerFactory() {
  let counter = 0;
  const fn = vi.fn(async () => {
    counter += 1;
    return {
      url: `https://preview.example.test/?sig=${counter}`,
      expiresAt: Date.now() + 60_000,
    };
  });
  return { fn, counter: () => counter };
}

describe("target/signed-url-cache", () => {
  it("signs once and caches for concurrent callers", async () => {
    const { fn } = fakeSignerFactory();
    const cache = new SignedUrlCache({ sign: fn, ttlSecs: 60, refreshSkewSecs: 5 });
    const [a, b, c] = await Promise.all([cache.current(), cache.current(), cache.current()]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it("invalidate() forces a refresh on next call", async () => {
    const { fn } = fakeSignerFactory();
    const cache = new SignedUrlCache({ sign: fn, ttlSecs: 60, refreshSkewSecs: 5 });
    const first = await cache.current();
    cache.invalidate();
    const second = await cache.current();
    expect(first).not.toBe(second);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("proactively refreshes near the skew boundary", async () => {
    vi.useFakeTimers();
    try {
      const { fn } = fakeSignerFactory();
      // TTL 10s, refresh 1s before => proactive refresh at ~9s.
      const cache = new SignedUrlCache({ sign: fn, ttlSecs: 10, refreshSkewSecs: 1 });
      await cache.current();
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_500);
      // give any scheduled microtasks a chance
      await Promise.resolve();
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() cancels future proactive refreshes", async () => {
    vi.useFakeTimers();
    try {
      const { fn } = fakeSignerFactory();
      const cache = new SignedUrlCache({ sign: fn, ttlSecs: 10, refreshSkewSecs: 1 });
      await cache.current();
      cache.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("if sign throws, callers get the rejection and no stale value is cached", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("boom"));
    const cache = new SignedUrlCache({ sign: fn, ttlSecs: 60, refreshSkewSecs: 5 });
    await expect(cache.current()).rejects.toThrow(/boom/);
    // Retry succeeds.
    fn.mockResolvedValueOnce({ url: "https://ok/", expiresAt: Date.now() + 60_000 });
    const ok = await cache.current();
    expect(ok).toBe("https://ok/");
  });
});
