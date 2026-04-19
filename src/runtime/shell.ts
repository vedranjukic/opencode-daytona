/**
 * Small shell-escaping / health-polling helpers shared by workspace-init
 * and proxy-bootstrap.
 */

/** Single-quote-wrap a string for safe use inside `bash -lc '…'`. */
export function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Poll a URL until it returns a 2xx or we run out of attempts. The response
 * body isn't inspected — this is a "is anything listening" health check
 * suitable for both opencode's `/app` and the Rust proxy's `/health`.
 */
export async function pollHealth(
  url: string,
  opts: { maxAttempts?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const maxAttempts = opts.maxAttempts ?? 60;
  const intervalMs = opts.intervalMs ?? 1000;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* connection refused while the server is still starting */
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const label = opts.label ?? "service";
  throw new Error(`${label} did not become healthy at ${url}`);
}
