import { describe, it, expect, vi, afterEach } from "vitest";
import { createPullDriver } from "../../src/sync/pull-driver.js";

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("sync/pull-driver", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("on-demand mode: start/stop are no-ops; pullNow triggers the pull fn", async () => {
    vi.useFakeTimers();
    const pull = vi.fn().mockResolvedValue(undefined);
    const d = createPullDriver({ mode: "on-demand", pull });
    d.start();
    // No timer advancing should trigger a pull in on-demand mode.
    vi.advanceTimersByTime(60_000);
    expect(pull).not.toHaveBeenCalled();
    await d.pullNow();
    expect(pull).toHaveBeenCalledTimes(1);
    await d.stop();
  });

  it("continuous mode: ticks at the configured interval", async () => {
    vi.useFakeTimers();
    const pull = vi.fn().mockResolvedValue(undefined);
    const d = createPullDriver({ mode: "continuous", intervalMs: 2000, pull });
    d.start();

    // Tick #1
    await vi.advanceTimersByTimeAsync(2000);
    expect(pull).toHaveBeenCalledTimes(1);
    // Tick #2
    await vi.advanceTimersByTimeAsync(2000);
    expect(pull).toHaveBeenCalledTimes(2);

    await d.stop();
  });

  it("continuous mode: floors intervals below 1s up to 1s to avoid stampede", async () => {
    vi.useFakeTimers();
    const pull = vi.fn().mockResolvedValue(undefined);
    const d = createPullDriver({ mode: "continuous", intervalMs: 50, pull });
    d.start();

    // 100ms: would be ~2 ticks at requested 50ms; with the 1s floor
    // it must still be zero ticks.
    await vi.advanceTimersByTimeAsync(100);
    expect(pull).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(950);
    expect(pull).toHaveBeenCalledTimes(1);

    await d.stop();
  });

  it("continuous mode: overlapping pulls are coalesced, not stacked", async () => {
    vi.useFakeTimers();

    let activeCalls = 0;
    let peak = 0;
    const gate = createDeferred<void>();
    const pull = vi.fn().mockImplementation(async () => {
      activeCalls++;
      peak = Math.max(peak, activeCalls);
      await gate.promise;
      activeCalls--;
    });

    const d = createPullDriver({ mode: "continuous", intervalMs: 1000, pull });
    d.start();

    // Tick #1 starts the slow pull.
    await vi.advanceTimersByTimeAsync(1000);
    // Next few ticks fire while the first is still in-flight.
    await vi.advanceTimersByTimeAsync(3000);

    gate.resolve();
    // Let any pending microtasks settle.
    await vi.advanceTimersByTimeAsync(0);

    expect(peak).toBe(1);
    await d.stop();
  });

  it("continuous mode: swallows errors and keeps ticking", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pull = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
    });
    const errs: unknown[] = [];
    const d = createPullDriver({
      mode: "continuous",
      intervalMs: 1000,
      pull,
      onError: (e) => errs.push(e),
    });
    d.start();

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    // Second tick should still have run even though first threw.
    expect(calls).toBe(2);
    expect(errs.length).toBe(1);

    await d.stop();
  });

  it("pullNow propagates errors (unlike the background timer)", async () => {
    const pull = vi.fn().mockRejectedValue(new Error("on-demand-boom"));
    const d = createPullDriver({ mode: "on-demand", pull });
    await expect(d.pullNow()).rejects.toThrow(/on-demand-boom/);
    await d.stop();
  });

  it("stop waits for in-flight pulls to settle", async () => {
    const gate = createDeferred<void>();
    let finished = false;
    const pull = vi.fn().mockImplementation(async () => {
      await gate.promise;
      finished = true;
    });
    const d = createPullDriver({ mode: "on-demand", pull });
    const pullPromise = d.pullNow();
    const stopPromise = d.stop();

    // Neither should resolve yet — the pull is still holding the gate.
    let stopResolved = false;
    stopPromise.then(() => (stopResolved = true));
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    gate.resolve();
    await pullPromise;
    await stopPromise;
    expect(finished).toBe(true);
  });

  it("pullNow is a no-op after stop()", async () => {
    const pull = vi.fn().mockResolvedValue(undefined);
    const d = createPullDriver({ mode: "on-demand", pull });
    await d.stop();
    await d.pullNow();
    expect(pull).not.toHaveBeenCalled();
  });
});
