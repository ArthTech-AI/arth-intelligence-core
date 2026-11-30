/**
 * GET /api/stream/sessions/[sessionId] — per-session SSE proxy.
 *
 * Proxies to the engine's /api/stream/sessions/:id endpoint (Hono, port 4319).
 * The engine owns the ArthEventBus and publishes span.added / session.updated /
 * segment.opened / segment.closed events. This dashboard route is the browser-
 * reachable entry point: it accepts the EventSource connection and pipes the
 * upstream SSE byte-for-byte through to the client.
 *
 * Why a proxy and not an in-process bus?
 *   The session ArthEventBus lives in the engine process (separate from the
 *   Next.js server). There is no shared-module path between them, so we must
 *   make an HTTP call to the engine and relay the stream. Contrast with the
 *   runs streams, which use an in-process RunEventBus.
 *
 * Engine side: packages/engine/src/api/sse-handler.ts (M2.1)
 * Client hook:  lib/use-session-stream.ts (useSessionStream)
 *
 * Auth: localhost-only (mirrors other stream proxies, plan task 3.B-10).
 * Last-Event-Id: forwarded to engine so it can emit a resync hint.
 */

import { type NextRequest } from "next/server";
import { engineAuthHeaders } from "@/lib/engine-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Engine base URL — same resolution as sessions-shared.ts and queries-traces.ts.
const ENGINE_URL =
  process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:4319";

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

interface RouteContext {
  params: Promise<{ sessionId: string }>;
}

export async function GET(req: NextRequest, ctx: RouteContext) {
  // localhost-only auth (mirrors run-sse-handler pattern, plan task 3.B-10).
  const host = req.headers.get("host");
  if (host) {
    const isLocalhost =
      host.startsWith("localhost:") ||
      host.startsWith("127.0.0.1:") ||
      host === "localhost" ||
      host === "127.0.0.1";
    if (!isLocalhost) {
      return new Response(
        JSON.stringify({ error: "SSE stream requires local access", code: "forbidden" }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  const { sessionId } = await ctx.params;

  // Forward Last-Event-Id so the engine can emit a resync hint on reconnect.
  const lastEventId =
    req.headers.get("last-event-id") ??
    new URL(req.url).searchParams.get("lastEventId") ??
    null;

  const upstreamHeaders: Record<string, string> = engineAuthHeaders({
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
  });
  if (lastEventId) {
    upstreamHeaders["Last-Event-ID"] = lastEventId;
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(
      `${ENGINE_URL}/api/stream/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: upstreamHeaders,
        // Tie the upstream connection lifetime to the client's request signal.
        signal: req.signal,
      },
    );
  } catch (err) {
    // The client going away (tab close, unmount, reconnect) aborts req.signal,
    // which aborts this fetch too — that's a clean close, not a failure.
    // Only a genuine engine-connect failure is a 503 (#252: treating aborts as
    // 503 caused reconnect churn — the client would see an "error" and retry
    // into another abort, flooding the proxy).
    if (isAbortError(err)) {
      return new Response(null, { status: 204 });
    }
    // Engine unreachable — respond with a short error the client will reconnect from.
    return new Response(
      'data: {"error":"engine unavailable"}\n\n',
      {
        status: 503,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      },
    );
  }

  if (!upstreamRes.ok || !upstreamRes.body) {
    return new Response(
      `data: {"error":"upstream ${upstreamRes.status}"}\n\n`,
      {
        status: upstreamRes.status,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      },
    );
  }

  // Pipe the upstream SSE byte-stream directly to the client.
  return new Response(upstreamRes.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // disable nginx buffering
    },
  });
}
