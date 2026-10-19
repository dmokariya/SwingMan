/**
 * Request-origin checks for the mutating API.
 *
 * The dashboard is unauthenticated and binds to loopback by default. Binding
 * alone is not enough: any web page the user visits can still POST to
 * localhost, and DNS rebinding can present a non-loopback Host header. These
 * helpers reject anything that is not a same-host request to a loopback (or
 * explicitly allowed remote) host.
 */

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Strip a trailing `:port` without mangling IPv6 literals like `[::1]:8080`. */
export function hostName(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon === -1) return trimmed;
  const before = trimmed.slice(0, colon);
  // An unbracketed IPv6 literal contains more than one colon; do not strip it.
  return before.includes(":") ? trimmed : before;
}

export function isLoopbackHost(hostHeader: string): boolean {
  return LOOPBACK_NAMES.has(hostName(hostHeader));
}

/**
 * Allow the request when its Origin is absent (curl/server-side) or its host
 * exactly matches the Host header. Cross-host browser requests are rejected.
 */
export function isAllowedOrigin(origin: string | undefined, hostHeader: string): boolean {
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return originHost === hostHeader.trim().toLowerCase();
}

/**
 * A mutating request is safe when it targets a loopback host, is same-origin,
 * and remote access has not been explicitly opted into. When
 * SWINGMAN_ALLOW_REMOTE=true the host may be non-loopback, but the same-origin
 * requirement still applies.
 */
export function isAllowedMutation(
  hostHeader: string | undefined,
  origin: string | undefined,
  allowRemote: boolean
): boolean {
  if (!hostHeader) return false;
  if (!allowRemote && !isLoopbackHost(hostHeader)) return false;
  return isAllowedOrigin(origin, hostHeader);
}
