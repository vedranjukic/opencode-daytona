/**
 * Sandbox → local-worktree pull scheduling.
 *
 * Owns *when* a pull happens; the actual work is delegated to an
 * injected `pull` function (in production, `pullOnce` from
 * `./pull-back.ts`). Two modes share the same surface:
 *
 *   - "on-demand"  : `start()`/`stop()` are no-ops. Only `pullNow()`
 *                    does anything. Called from `removeImpl` and from
 *                    the adaptor's exported `pullFromSandbox(info)`.
 *   - "continuous" : `start()` kicks off a `setInterval` loop. Each tick
 *                    runs `pull` with a dirty-latch so a long-running
 *                    rsync never stacks up behind the next tick.
 *
 * Failures in continuous mode are logged and swallowed — a transient
 * ssh hiccup shouldn't kill the user's whole session. `pullNow()`
 * surfaces errors so callers can report them.
 */

export type SyncMode = "on-demand" | "continuous";

export interface PullDriverOptions {
  mode: SyncMode;
  /** Milliseconds between ticks in continuous mode. Floor applied. */
  intervalMs?: number;
  /** Executes a single reverse sync. Must be idempotent. */
  pull: () => Promise<void>;
  /** Optional hook for surfacing continuous-mode failures. */
  onError?: (err: unknown) => void;
}

export interface PullDriver {
  readonly mode: SyncMode;
  /** Begin ticking (no-op in on-demand mode). Safe to call repeatedly. */
  start(): void;
  /** Stop ticking + wait for any in-flight pull to settle. */
  stop(): Promise<void>;
  /** Force a pull now, regardless of mode. Errors propagate. */
  pullNow(): Promise<void>;
}

const MIN_INTERVAL_MS = 1000;

export function createPullDriver(opts: PullDriverOptions): PullDriver {
  const mode = opts.mode;
  const interval = Math.max(opts.intervalMs ?? 5000, MIN_INTERVAL_MS);
  const onError =
    opts.onError ??
    ((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.error(`[opencode-daytona] pull-driver: ${msg}`);
    });

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  // Serialize: if a pull is running, the next call awaits it instead of
  // starting in parallel (rsync on the same target races badly).
  const runOne = async (): Promise<void> => {
    if (inFlight) {
      // Coalesce: callers get the currently-running pull's result.
      await inFlight;
      return;
    }
    const p = opts.pull().finally(() => {
      inFlight = null;
    });
    inFlight = p;
    await p;
  };

  return {
    get mode() {
      return mode;
    },
    start(): void {
      if (mode !== "continuous") return;
      if (stopped) return;
      if (timer) return;
      timer = setInterval(() => {
        // Fire-and-forget; errors swallowed via onError. `runOne` already
        // handles overlap so a slow pull can span multiple ticks.
        runOne().catch(onError);
      }, interval);
      // Allow the Node process to exit even if we forgot to stop the
      // driver — this is a background pull, not a user-blocking task.
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          /* swallow — stop() should never throw */
        }
      }
    },
    async pullNow(): Promise<void> {
      if (stopped) return;
      await runOne();
    },
  };
}
