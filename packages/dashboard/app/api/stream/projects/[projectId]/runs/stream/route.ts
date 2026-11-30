/**
 * GET /api/stream/projects/[projectId]/runs/stream — per-project SSE stream (in-process bus).
 *
 * ALSO mounted inside engine at packages/engine/src/api/run-sse-handler.ts
 * (Hono, port 4319) for diagnostic / external subscribers.
 *
 * Emits RunSummaryUpdate objects only (NOT full RunEvents). Clients use this to
 * keep run-list row statuses up to date without subscribing to every individual
 * run's event stream.
 *
 * Auth: localhost-only (mirrors engine handler, plan task 3.B-10).
 *
 * SSE protocol:
 *   - Immediately emits `resync` event with projectId + timestamp.
 *   - Each RunSummaryUpdate → `id: {projectId}:{runId}:{updatedAt}`,
 *     `event: run.summary.updated`, `data: {json}`.
 *   - Heartbeat comment every 25s.
 *   - Cleanup on disconnect: bus.unsubscribe().
 */

import { NextRequest } from "next/server";
import { getRunEventBus } from "@/lib/runs-runtime";
import type { RunSummaryUpdate } from "@arth/engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 25_000;

function sseMessage(opts: { id?: string; event?: string; data: string }): Uint8Array {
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
  params: Promise<{ projectId: string }>;
}

export async function GET(req: NextRequest, ctx: RouteContext) {
  // 3.B-10: localhost-only auth.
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

  const { projectId } = await ctx.params;
  const bus = getRunEventBus();

  const stream = new ReadableStream({
    start(controller) {
      // Resync hint on connect.
      controller.enqueue(
        sseMessage({
          event: "resync",
          data: JSON.stringify({
            scope: "project",
            projectId,
            at: new Date().toISOString(),
          }),
        }),
      );

      let closed = false;
      const queue: RunSummaryUpdate[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeProject(projectId, (summary) => {
        if (closed) return;
        queue.push(summary);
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

      async function drain() {
        while (!closed) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              resolveNext = resolve;
            });
            continue;
          }
          const summary = queue.shift()!;
          try {
            controller.enqueue(
              sseMessage({
                id: `${summary.projectId}:${summary.runId}:${summary.updatedAt}`,
                event: "run.summary.updated",
                data: JSON.stringify(summary),
              }),
            );
          } catch {
            cleanup();
            break;
          }
        }
      }

      req.signal.addEventListener("abort", cleanup, { once: true });
      drain().catch(cleanup);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
