/**
 * Host-header / DNS-rebinding guard — shared by the engine (Hono middleware)
 * and the dashboard (Next.js middleware).
 *
 * Why: both services bind 127.0.0.1, but a web page in the user's browser can
 * still reach them through DNS rebinding. An attacker domain that re-resolves
 * to 127.0.0.1 makes the browser send `Host: attacker.example` to the loopback
 * port, and the page then reads the response as same-origin. Refusing any Host
 * that is not a loopback name closes that path, because the attacker cannot
 * make the browser send `Host: 127.0.0.1` for its own origin.
 *
 * Pure functions, no Node imports: the dashboard middleware runs in the Edge
 * runtime. Env is passed in so tests and both servers read it the same way.
 */

/** Names that are always accepted, on any port. Exact match: `localhost.evil.com` is not loopback. */
export const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "localhost", "::1"];

/**
 * Container-internal names the shipped stack uses, accepted only inside the
 * Docker image (ARTH_IN_CONTAINER=1) and only for server-to-server requests
 * (HostCheckOptions.containerNames):
 *   - `arthai-intelligence`: container_name in docker-compose.production.yml and
 *     the CLI compose template; arth-memory's OTEL exporter targets
 *     http://arthai-intelligence:4319 (docker-compose.arth.yml).
 *   - `arth_intelligence`: the arth_shared network alias (docker-compose.production.yml);
 *     arth-memory and arth-router export OTLP to it.
 *   - `app`: the compose service name; the cloud sandbox calls the Hub back on
 *     http://app:3000 (ARTH_CLOUD_HUB_BASE in `arth cloud-setup` and the compose comments).
 */
export const CONTAINER_HOSTNAMES: readonly string[] = ["app", "arthai-intelligence", "arth_intelligence"];

/** Env var: comma-separated extra hostnames (exact, no port, no wildcard) for reverse-proxy users. */
export const ALLOWED_HOSTS_VAR = "ARTH_ALLOWED_HOSTS";

export type HostGuardEnv = Record<string, string | undefined>;

// A DNS name (labels of letters, digits, `-`, `_`) or a dotted IPv4 literal.
const NAME_RE = /^[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*$/;
const PORT_RE = /^[0-9]{1,5}$/;
const IPV6_RE = /^[0-9a-f:.]+$/;

/**
 * Parse a Host header (`name`, `name:port`, `[v6]`, `[v6]:port`) into a
 * lower-cased hostname (brackets stripped). Anything else (empty, spaces,
 * userinfo, a path, a bare IPv6 literal, a bad port) returns null.
 */
export function parseHostHeader(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end < 0) return null;
    const addr = v.slice(1, end);
    const rest = v.slice(end + 1);
    if (!addr || !IPV6_RE.test(addr)) return null;
    if (rest !== "" && !(rest.startsWith(":") && PORT_RE.test(rest.slice(1)))) return null;
    return addr;
  }
  const colon = v.lastIndexOf(":");
  const name = colon >= 0 ? v.slice(0, colon) : v;
  if (colon >= 0 && !PORT_RE.test(v.slice(colon + 1))) return null;
  return NAME_RE.test(name) ? name : null;
}

/**
 * Parse ARTH_ALLOWED_HOSTS. Each comma-separated entry must be one exact
 * hostname (no port, no scheme, no wildcard, no leading dot; an IDN must be
 * written in its punycode `xn--` form, which is what the Host header carries). Invalid entries
 * are dropped and returned in `invalid` so a server can say so at boot.
 */
export function parseAllowedHosts(value: string | undefined): { hosts: string[]; invalid: string[] } {
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const part of (value ?? "").split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("*") || !NAME_RE.test(entry)) {
      invalid.push(part.trim());
      continue;
    }
    hosts.push(entry);
  }
  return { hosts, invalid };
}

export interface HostCheckOptions {
  /**
   * Accept the container-internal names (CONTAINER_HOSTNAMES) for this request.
   * Callers pass true only for server-to-server traffic: inside the Docker image
   * (ARTH_IN_CONTAINER=1), with NO `Origin` and NO `Sec-Fetch-Site` header (see
   * isBrowserRequest). The image publishes 127.0.0.1:3000/4319 to the host, so a
   * host browser whose resolver maps `app` to 127.0.0.1 (a hostile DNS server or
   * a DHCP search domain) must not get in through these names.
   */
  containerNames?: boolean;
}

/** Every hostname a request's Host may name under this env. */
export function allowedHostnames(env: HostGuardEnv, opts: HostCheckOptions = {}): Set<string> {
  const set = new Set<string>(LOOPBACK_HOSTNAMES);
  if (opts.containerNames === true && env.ARTH_IN_CONTAINER === "1") for (const h of CONTAINER_HOSTNAMES) set.add(h);
  for (const h of parseAllowedHosts(env[ALLOWED_HOSTS_VAR]).hosts) set.add(h);
  return set;
}

/** True when the Host header names an allowed hostname (any port). A missing or malformed Host is refused. */
export function isAllowedHost(hostHeader: string | null | undefined, env: HostGuardEnv, opts: HostCheckOptions = {}): boolean {
  const name = parseHostHeader(hostHeader);
  return name !== null && allowedHostnames(env, opts).has(name);
}

/**
 * True when a request carries a header only browsers send: `Origin` or
 * `Sec-Fetch-Site` (every current browser sends Sec-Fetch-Site on every request).
 * OTLP exporters, the cloud sandbox, curl and server-side fetches send neither.
 */
export function isBrowserRequest(origin: string | null | undefined, secFetchSite: string | null | undefined): boolean {
  return (origin !== null && origin !== undefined) || (secFetchSite !== null && secFetchSite !== undefined);
}

/**
 * True when Sec-Fetch-Site says another site started the request (`cross-site`)
 * or a sibling on the same site did (`same-site`, e.g. a page on another
 * localhost port). Refused on state-changing requests and /api/admin/*.
 * `same-origin` and `none` (the user typed the URL) pass.
 */
export function isCrossSiteFetch(secFetchSite: string | null | undefined): boolean {
  const v = (secFetchSite ?? "").trim().toLowerCase();
  return v === "cross-site" || v === "same-site";
}

/**
 * True when a browser Origin is a loopback origin or names a host in
 * ARTH_ALLOWED_HOSTS (a reverse proxy's public name). Container-internal names
 * never count here: no browser page is served from them. `null` and anything
 * that is not an http(s) origin are refused.
 *
 * Trade-off (documented in the README): the match is on the hostname only.
 * Any loopback origin on any port (another local dev server, too) is trusted,
 * and an ARTH_ALLOWED_HOSTS name is trusted on either scheme and any port.
 * Sec-Fetch-Site (isCrossSiteFetch) is what refuses a page on another port.
 */
export function isAllowedOrigin(origin: string, env: HostGuardEnv): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const name = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK_HOSTNAMES.includes(name)) return true;
  return parseAllowedHosts(env[ALLOWED_HOSTS_VAR]).hosts.includes(name);
}

/** One-line warning for ARTH_ALLOWED_HOSTS entries that were ignored, or null. */
export function allowedHostsInvalidMessage(env: HostGuardEnv): string | null {
  const { invalid } = parseAllowedHosts(env[ALLOWED_HOSTS_VAR]);
  if (invalid.length === 0) return null;
  return (
    `WARNING: ignoring ${ALLOWED_HOSTS_VAR} entries ${invalid.map((v) => JSON.stringify(v)).join(", ")}: ` +
    "each entry must be one exact hostname (no port, scheme or wildcard; write an IDN in its xn-- form)."
  );
}

/** Methods that change state (an Origin on these is checked). */
export function isStateChangingMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m !== "GET" && m !== "HEAD" && m !== "OPTIONS";
}

/** Plain-text refusal for a disallowed Host (served with status 421). */
export const HOST_REFUSED_MESSAGE =
  "Misdirected request: the Host header is not an allowed name (DNS-rebinding guard). " +
  "Use http://127.0.0.1:<port> or http://localhost:<port>; a reverse proxy's hostname goes in ARTH_ALLOWED_HOSTS.\n";

/** Plain-text refusal for a disallowed browser Origin (served with status 403). */
export const ORIGIN_REFUSED_MESSAGE =
  "Forbidden: cross-origin request refused (the Origin is not a loopback origin or an ARTH_ALLOWED_HOSTS name).\n";

/** Plain-text refusal for Sec-Fetch-Site cross-site / same-site on a protected request (status 403). */
export const CROSS_SITE_REFUSED_MESSAGE =
  "Forbidden: cross-site request refused (Sec-Fetch-Site is cross-site or same-site).\n";
