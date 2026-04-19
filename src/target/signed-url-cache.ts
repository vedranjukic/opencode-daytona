/**
 * Cache for a single, refreshing signed URL.
 *
 * Exactly one `sign()` call may be in flight at any time; all concurrent
 * `current()` callers share that promise (coalesced). A timer proactively
 * refreshes `refreshSkewSecs` before `expiresAt`. `invalidate()` forces a
 * refresh on the next `current()`.
 */

export interface SignerResult {
  url: string;
  /** Absolute epoch-ms at which the signature becomes invalid. */
  expiresAt: number;
}

export interface SignedUrlCacheOptions {
  sign(): Promise<SignerResult>;
  ttlSecs: number;
  refreshSkewSecs: number;
}

export class SignedUrlCache {
  private readonly opts: SignedUrlCacheOptions;
  private cached: SignerResult | null = null;
  private inflight: Promise<SignerResult> | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SignedUrlCacheOptions) {
    this.opts = opts;
  }

  async current(): Promise<string> {
    if (this.stopped) throw new Error("SignedUrlCache stopped");
    if (this.cached) return this.cached.url;
    if (this.inflight) return (await this.inflight).url;
    return (await this.refresh()).url;
  }

  invalidate(): void {
    this.cached = null;
    this.clearTimer();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.cached = null;
    this.inflight = null;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async refresh(): Promise<SignerResult> {
    if (this.inflight) return this.inflight;
    const p = this.opts
      .sign()
      .then((res) => {
        if (this.stopped) return res;
        this.cached = res;
        this.scheduleProactiveRefresh();
        return res;
      })
      .catch((err) => {
        // Do not cache failed result; keep previous cache invalid.
        this.cached = null;
        throw err;
      })
      .finally(() => {
        this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  private scheduleProactiveRefresh(): void {
    this.clearTimer();
    if (this.stopped || !this.cached) return;
    // Use ttlSecs as the scheduling basis — `expiresAt` from the signer is
    // informational and may be further in the future than we intend to keep
    // the grant. We refresh `refreshSkewSecs` before the TTL elapses.
    const ttlMs = this.opts.ttlSecs * 1000;
    const skewMs = this.opts.refreshSkewSecs * 1000;
    const ms = Math.max(0, ttlMs - skewMs);
    this.timer = setTimeout(() => {
      if (this.stopped) return;
      // Fire and forget; errors will surface on next current() call.
      this.refresh().catch(() => {
        /* swallow; next current() will retry */
      });
    }, ms);
    // Don't hold the event loop open for this.
    if (typeof (this.timer as any)?.unref === "function") {
      (this.timer as any).unref();
    }
  }
}
