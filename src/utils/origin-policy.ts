/**
 * Shared policy for approved image URL origins.
 *
 * Images must be served over HTTPS everywhere except loopback development,
 * where the API itself runs on plain HTTP (`http://localhost:5000`). Only
 * loopback hostnames may use `http:`; every other host requires `https:`.
 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

/** True when an image URL may use its protocol (HTTPS, or loopback HTTP). */
export function isAllowedImageProtocol(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHostname(url.hostname);
}
