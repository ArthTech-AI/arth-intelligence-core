/**
 * Engine request guards against DNS rebinding and cross-site writes.
 *
 * Registered first in server.ts, so they run before auth and every handler:
 *
 *   1. Host allow-list (every route): the Host header must name 127.0.0.1,
 *      localhost or [::1] (any port), or an exact ARTH_ALLOWED_HOSTS name.
 *      Inside the Docker image the container-internal names (arthai-intelligence,
 *      arth_intelligence, app) are accepted too, but only for server-to-server
 *      requests: no Origin and no Sec-Fetch-Site header. Anything else gets 421
 *      with a plain-text message. A request without a Host header is refused
 *      unless its request target is absolute-form (then the URL host is checked).
 *   2. Ingest routes (/v1/traces, /v1/metrics, /v1/logs, /api/ingest/jsonl):
 *      any Origin header gets 403. Browsers always send Origin on a POST; OTEL
 *      exporters and the hook/backfill curl never do. Same rule #270 gave /v1/logs.
 *   3. State-changing requests (POST/PUT/PATCH/DELETE) and /api/admin/*:
 *      `Sec-Fetch-Site: cross-site|same-site` gets 403, and so does a browser
 *      Origin that is not a loopback origin or an ARTH_ALLOWED_HOSTS name.
 *      No Origin (server-side callers such as the dashboard) passes.
 *
 * Env is read per request so tests (and a restarted engine) see the current value.
 */

import type { IncomingMessage } from "node:http";
import type { Context, MiddlewareHandler } from "hono";
import {
  CROSS_SITE_REFUSED_MESSAGE,
  HOST_REFUSED_MESSAGE,
  ORIGIN_REFUSED_MESSAGE,
  allowedHostsInvalidMessage,
  isAllowedHost,
  isAllowedOrigin,
  isBrowserRequest,
  isCrossSiteFetch,
  isStateChangingMethod,
  type HostGuardEnv,
} from "@arth/shared";

/** Routes OTLP exporters and the hook/backfill scripts write to. No browser ever needs them. */
export const INGEST_PATHS: readonly string[] = ["/v1/traces", "/v1/metrics", "/v1/logs", "/api/ingest/jsonl"];

function plain(body: string, status: 403 | 421): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
  });
}

/** Host of the request URL: the absolute-form request target when one was sent, else the Host header. */
function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * The raw Node request when served by @hono/node-server (c.env.incoming), else
 * undefined: an in-process `app.request()` / `app.fetch()` call, which no
 * network client can make.
 */
function incomingOf(c: Context): IncomingMessage | undefined {
  const env = c.env as { incoming?: IncomingMessage } | undefined;
  return env?.incoming;
}

export function hostGuard(getEnv: () => HostGuardEnv = () => process.env): MiddlewareHandler {
  return async (c, next) => {
    const env = getEnv();
    const origin = c.req.header("origin");
    const secFetchSite = c.req.header("sec-fetch-site");
    const opts = { containerNames: !isBrowserRequest(origin, secFetchSite) };

    // The Host header is what a rebinding browser controls. @hono/node-server
    // builds the URL from it (or from an absolute-form target), so check both.
    const header = c.req.header("host");
    if (header === undefined) {
      // Fail closed: over the network a missing Host is accepted only for an
      // absolute-form target (`POST http://127.0.0.1:4319/v1/traces HTTP/1.1`),
      // whose URL host is then checked below.
      const incoming = incomingOf(c);
      if (incoming && !/^https?:\/\//i.test(incoming.url ?? "")) return plain(HOST_REFUSED_MESSAGE, 421);
    } else if (!isAllowedHost(header, env, opts)) {
      return plain(HOST_REFUSED_MESSAGE, 421);
    }
    if (!isAllowedHost(urlHost(c.req.url), env, opts)) return plain(HOST_REFUSED_MESSAGE, 421);

    if (origin !== undefined && INGEST_PATHS.includes(c.req.path)) {
      // Exactly the /v1/logs contract from #270 (JSON body, 403), now on every ingest route.
      return c.json({ error: "Requests carrying an Origin header are refused" }, 403);
    }
    if (isStateChangingMethod(c.req.method) || c.req.path.startsWith("/api/admin/")) {
      if (isCrossSiteFetch(secFetchSite)) return plain(CROSS_SITE_REFUSED_MESSAGE, 403);
      if (origin !== undefined && !isAllowedOrigin(origin, env)) return plain(ORIGIN_REFUSED_MESSAGE, 403);
    }
    await next();
  };
}

/** Boot-time warning for ARTH_ALLOWED_HOSTS entries that were ignored (wildcards, ports, schemes, non-xn-- IDNs). */
export function allowedHostsWarning(env: HostGuardEnv = process.env): string | null {
  const m = allowedHostsInvalidMessage(env);
  return m ? `[arth-engine] ${m}` : null;
}
