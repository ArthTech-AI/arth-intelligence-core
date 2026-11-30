/**
 * GET /api/stream/runs/[runId] — per-run SSE stream (in-process bus).
 *
 * ALSO mounted inside engine at packages/engine/src/api/run-sse-handler.ts
 * (Hono, port 4319) for diagnostic / external subscribers.
 *
 * This in-process Next.js handler is the CANONICAL consumer path. Because the
 * RunRunner singleton lives in the Next.js dashboard process, the RunEventBus
 * singleton (module-cached via getRunEventBus()) is shared between the runner
 * and THIS handler. That is the whole point — events published by the runner
 * reach clients without any cross-process transport.
 *
 * Auth: localhost-only (mirrors engine handler, plan task 3.B-10).
 * TODO(multi-user): replace with project ACL + bearer token when moving to cloud.
 *
 * SSE protocol (mirrors engine handler exactly):
 *   - Immediately emits `resync` event with currentSeq + metadata.
 *   - Each RunEvent → `id: {runId}:{seq}`, `event: {type}`, `data: {json}`.
 *   - Heartbeat comment `: heartbeat` every 25s (keeps proxies alive).
 *   - Backpressure: head-drop at MAX_QUEUE_DEPTH, system narration emitted.
 *   - Cleanup: bus.unsubscribe() + interval cleared on client disconnect.
 *
 * Last-Event-Id: passed as query param `?lastEventId=` (EventSource cannot
 * send custom headers). v1 triggers a client refetch — no buffer replay yet.
 */

import { NextRequest } from "next/server";
import { getRunEventBus } from "@/lib/runs-runtime";
import type { RunEvent } from "@arth/engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 25_000;
const MAX_QUEUE_DEPTH = 500;

// Encode one SSE message. Spec: each field on its own line, terminated by \n\n.
function sseMessage(opts: {
  id?: string;
  event?: string;
  data: string;
}): Uint8Array {
  const enc = new TextEncoder();
  let msg = "";
  if (opts.id) msg += `id: ${opts.id}\n`;
  if (opts.event) msg += `event: ${opts.event}\n`;
  msg += `data: ${opts.data}\n\n`;
  return enc.encode(msg);
}

function heartbeatBytes(): Uint8Array {
  return new TextEncoder().encode(": heartbeat\n\n");
}

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function GET(req: NextRequest, ctx: RouteContext) {
  // 3.B-10: localhost-only auth.
  // A missing host header (programmatic/test access) is treated as local.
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

  const { runId } = await ctx.params;
  const url = new URL(req.url);
  const lastEventId =
    url.searchParams.get("lastEventId") ??
    req.headers.get("last-event-id") ??
    null;

  const bus = getRunEventBus();

  const stream = new ReadableStream({
    start(controller) {
      // Resync hint — emitted immediately so client knows currentSeq on connect.
      controller.enqueue(
        sseMessage({
          event: "resync",
          data: JSON.stringify({
            scope: "run",
            runId,
            currentSeq: bus.currentSeq(runId),
            lastEventId,
            at: new Date().toISOString(),
          }),
        }),
      );

      let closed = false;
      const queue: RunEvent[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeRun(runId, (event) => {
        if (closed) return;
        if (queue.length >= MAX_QUEUE_DEPTH) {
          // Head-drop: evict oldest event to make room for the newest.
          queue.shift();
          // Emit a system narration through the bus (not directly into the queue)
          // so all subscribers observe the throttle warning.
          bus.publish({
            type: "run.narration",
            runId,
            phaseId: null,
            kind: "system",
            payload: { message: "narration throttled", dropped: 1 },
            narrationSeq: -1,
          });
        }
        queue.push(event);
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      });

      const heartbeatInterval = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(heartbeatBytes());
          } catch {
            // client gone
          }
        }
      }, HEARTBEAT_MS);

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeatInterval);
        unsubscribe();
        // Wake the drain loop so it can exit.
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
        try {
          controller.close();
        } catch {
          // already closed
        }
      }

      // Drain loop: pull from queue, push to stream. Suspends when queue is empty.
      async function drain() {
        while (!closed) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              resolveNext = resolve;
            });
            continue;
          }
          const event = queue.shift()!;
          try {
            controller.enqueue(
              sseMessage({
                id: `${event.runId}:${event.seq}`,
                event: event.type,
                data: JSON.stringify(event),
              }),
            );
          } catch {
            // Stream was closed by the client — clean up and stop.
            cleanup();
            break;
          }
        }
      }

      // Wire AbortSignal so cleanup fires when the client disconnects.
      req.signal.addEventListener("abort", cleanup, { once: true });

      // Start draining asynchronously. Errors here are non-fatal (cleanup called).
      drain().catch(cleanup);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // disable nginx buffering
    },
  });
}
