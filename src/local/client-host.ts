/**
 * Map a host bind address from Docker / Apple Container port publishing
 * to a hostname the OpenCode desktop shell can actually open.
 *
 * Published ports often report `0.0.0.0` or `::` meaning "all
 * interfaces". Chromium/Electron does not treat `http://0.0.0.0:port` as
 * a usable document URL the way curl does, which surfaces as a blank
 * workspace panel while the opencode process stays alive.
 */
export function clientHostForBindAddress(
  hostIp: string,
  fallback: string = "127.0.0.1",
): string {
  const raw = (hostIp ?? "").trim();
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (
    lower === "0.0.0.0" ||
    lower === "*" ||
    lower === "::" ||
    lower === "[::]"
  ) {
    return fallback;
  }
  if (lower === "::ffff:127.0.0.1" || raw === "[::ffff:127.0.0.1]") {
    return "127.0.0.1";
  }
  return raw;
}
