/**
 * DNS-rebinding / cross-site guard for the dashboard. Same rules as the
 * engine's server/host-guard.ts, from the same @arth/shared/host-guard helpers:
 *
 *   1. Host allow-list (every request, before any route or page): 127.0.0.1,
 *      localhost or [::1] on any port, plus exact ARTH_ALLOWED_HOSTS names.
 *      Inside the Docker image the container-internal names are accepted too,
 *      but only on the cloud sandbox's callback paths (/api/cloud-otlp/*,
 *      /api/cloud-runs/*; the sandbox calls back on http://app:3000) and only
 *      without an Origin or Sec-Fetch-Site header (no browser). Else 421.
 *   2. State-changing requests (POST/PUT/PATCH/DELETE, server actions included)
 *      and /api/admin/* (the export): `Sec-Fetch-Site: cross-site|same-site`
 *      gets 403, and so does a browser Origin that is not a loopback origin or
 *      an ARTH_ALLOWED_HOSTS name. No Origin (the sandbox, curl) passes.
 *
 * Env is read per request (process.env at runtime, not inlined at build), so
 * the image's ARTH_IN_CONTAINER=1 applies.
 */

import { NextResponse, type NextRequest } from "next/server";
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
} from "@arth/shared/host-guard";

/** Paths the cloud sandbox calls back on (cloud-endpoints.ts): the only place container names are accepted. */
const SANDBOX_CALLBACK_PREFIXES = ["/api/cloud-otlp/", "/api/cloud-runs/"];

function plain(body: string, status: 403 | 421): NextResponse {
  return new NextResponse(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
  });
}

function env(): HostGuardEnv {
  return {
    ARTH_IN_CONTAINER: process.env.ARTH_IN_CONTAINER,
    ARTH_ALLOWED_HOSTS: process.env.ARTH_ALLOWED_HOSTS,
  };
}

// Warn once per distinct ARTH_ALLOWED_HOSTS value, like the engine does at boot.
let warnedFor: string | undefined;
function warnInvalidAllowedHosts(e: HostGuardEnv): void {
  const raw = e.ARTH_ALLOWED_HOSTS ?? "";
  if (raw === warnedFor) return;
  warnedFor = raw;
  const m = allowedHostsInvalidMessage(e);
  if (m) console.warn(`[arth-dashboard] ${m}`);
}

export function middleware(req: NextRequest): NextResponse {
  const e = env();
  warnInvalidAllowedHosts(e);
  const path = req.nextUrl.pathname;
  const origin = req.headers.get("origin");
  const secFetchSite = req.headers.get("sec-fetch-site");
  const containerNames =
    !isBrowserRequest(origin, secFetchSite) && SANDBOX_CALLBACK_PREFIXES.some((p) => path.startsWith(p));

  // A missing Host is refused too: every browser sends one.
  if (!isAllowedHost(req.headers.get("host"), e, { containerNames })) return plain(HOST_REFUSED_MESSAGE, 421);

  if (isStateChangingMethod(req.method) || path.startsWith("/api/admin/")) {
    if (isCrossSiteFetch(secFetchSite)) return plain(CROSS_SITE_REFUSED_MESSAGE, 403);
    if (origin !== null && !isAllowedOrigin(origin, e)) return plain(ORIGIN_REFUSED_MESSAGE, 403);
  }

  return NextResponse.next();
}

// Every path, static assets included: a rebinding page must not read anything.
export const config = { matcher: "/:path*" };
