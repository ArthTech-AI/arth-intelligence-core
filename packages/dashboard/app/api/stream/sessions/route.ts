/**
 * GET /api/stream/sessions — wildcard SSE proxy (all sessions).
 *
 * Proxies to the engine's /api/stream/sessions endpoint (Hono, port 4319).
 * Used by Hub, /traces, and Experiments pages to drive SSE-based router.refresh()
 * so list views update in <500ms after a span lands (vs the legacy 5s/10s poll).
 *
 * Client hook: lib/use-session-stream.ts (useAllSessionsStream)
 * Engine side: packages/engine/src/api/sse-handler.ts (M2.1)
 *
 * Auth: localhost-only (mirrors other stream proxies, plan task 3.B-10).
 */

import { type NextRequest } from "next/server";
import { engineAuthHeaders } from "@/lib/engine-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ENGINE_URL =
  process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:4319";

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export async function GET(req: NextRequest) {
  // localhost-only auth.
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
    upstreamRes = await fetch(`${ENGINE_URL}/api/stream/sessions`, {
      headers: upstreamHeaders,
      signal: req.signal,
    });
  } catch (err) {
    // The client going away (tab close, unmount, reconnect) aborts req.signal,
    // which aborts this fetch too — that's a clean close, not a failure.
    // Only a genuine engine-connect failure is a 503 (#252: treating aborts as
    // 503 caused reconnect churn — the client would see an "error" and retry
    // into another abort, flooding the proxy).
    if (isAbortError(err)) {
      return new Response(null, { status: 204 });
    }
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

  return new Response(upstreamRes.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
