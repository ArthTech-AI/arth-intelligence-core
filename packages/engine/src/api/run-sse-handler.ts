/**
 * Run SSE handler — streams RunEvent updates to dashboard clients.
 *
 * Phase 1 foundation; wired into Hono at server.ts.
 *
 * NOTE: These same routes are ALSO mounted inside the Next.js dashboard process
 * as native Route Handlers (app/api/stream/runs/[runId]/route.ts and
 * app/api/stream/projects/[projectId]/runs/stream/route.ts). The dashboard
 * in-process handlers are the CANONICAL consumer path because the RunRunner
 * singleton lives in the Next.js process — same process = same RunEventBus
 * singleton = events flow without cross-process transport.
 *
 * This Hono handler is preserved for:
 *   - Diagnostic / external subscribers connecting directly to port 4319
 *   - Standalone engine deployments where the dashboard is not co-located
 *   - Development tooling that bypasses the Next.js server
 *
 * Both endpoints implement the identical SSE protocol so clients can target
 * either one by setting NEXT_PUBLIC_ENGINE_URL.
 *
 * Exposes two routes:
 *   GET /api/stream/runs/:runId
 *       — per-run subscription (orchestrate detail view)
 *   GET /api/stream/projects/:projectId/runs/stream
 *       — per-project wildcard subscription (run-list view; summary updates only)
 *
 * Each RunEvent becomes one SSE message:
 *   id:    `{runId}:{seq}` (used for Last-Event-ID reconnect)
 *   event: RunEvent.type (e.g., 'run.phase.started')
 *   data:  JSON-serialized RunEvent
 *
 * Heartbeat: `: heartbeat` comment every 25s — keeps proxies/load-balancers
 * from killing idle connections. Comments don't fire client onmessage.
 *
 * Last-Event-ID (v1): on reconnect with a Last-Event-ID header, the handler
 * emits a `resync` event carrying currentSeq so the client knows how much
 * it missed. Full delta replay (buffer last N events per run) is Phase 3+.
 *
 * Mirrors sse-handler.ts patterns exactly.
 */

import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { RunEvent, RunEventBus, RunSummaryUpdate } from "./run-sse-bus.js";
import { getRunEventBus } from "./run-sse-bus.js";

const HEARTBEAT_MS = 25_000;

/**
 * Maximum depth of the per-subscriber queue.
 *
 * Backpressure policy (slow-subscriber / fast-publisher scenario):
 *   When a subscriber's queue reaches MAX_QUEUE_DEPTH, the OLDEST event is
 *   dropped (head-drop / FIFO eviction) to make room for the newest event.
 *   A `kind='system'` RunNarrationEvent with payload `{ message: 'narration
 *   throttled', dropped: 1 }` is emitted to the bus (not directly into the
 *   queue — avoids recursion) so the client can show a "some events were
 *   dropped" indicator.
 *
 *   Rationale: prefer dropping old events over unbounded memory growth.
 *   Clients must always call GET /api/runs/:id on reconnect to resync full
 *   state — the stream is a delta feed, not a source of truth.
 */
const MAX_QUEUE_DEPTH = 500;

/**
 * Register run SSE routes on the given Hono app.
 *
 * The bus is injectable so tests can pass an isolated RunEventBus. In the
 * server bootstrap path, the singleton from getRunEventBus() is used.
 */
export function registerRunSseRoutes(app: Hono, bus: RunEventBus = getRunEventBus()): void {
  // ─── Per-run stream (detail view) ──────────────────────────────────────────

  app.get("/api/stream/runs/:runId", (c) => {
    // 3.B-10 (plan task SSE auth scoping): today this is a single-user local-first
    // product, so we enforce that requests originate from localhost only.
    // A missing host header (e.g., programmatic/test access) is treated as local.
    // TODO(multi-user, plan task 3.B-10): when moving to cloud, replace this
    // localhost check with a proper project ACL + bearer-token authentication.
    const host = c.req.header("host");
    if (host) {
      const isLocalhost =
        host.startsWith("localhost:") ||
        host.startsWith("127.0.0.1:") ||
        host === "localhost" ||
        host === "127.0.0.1";
      if (!isLocalhost) {
        return c.json({ error: "SSE stream requires local access", code: "forbidden" }, 403);
      }
    }

    const runId = c.req.param("runId");
    const lastEventId = c.req.header("Last-Event-ID") ?? null;

    return streamSSE(c, async (stream) => {
      // Resync hint on connect (or reconnect). Client uses currentSeq to determine
      // how many events it missed; v1 triggers a full refetch from REST endpoint.
      await stream.writeSSE({
        event: "resync",
        data: JSON.stringify({
          scope: "run",
          runId,
          currentSeq: bus.currentSeq(runId),
          lastEventId,
          at: new Date().toISOString(),
        }),
      });

      let aborted = false;
      const queue: RunEvent[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeRun(runId, (event) => {
        if (queue.length >= MAX_QUEUE_DEPTH) {
          // Head-drop: evict the oldest event to make room for the newest.
          queue.shift();
          // Emit a system narration to the bus (NOT the queue directly) so all
          // subscribers see the throttle warning. This does not recurse because
          // the emitted event goes through bus.publish() → listener callback,
          // and queue.length will be MAX_QUEUE_DEPTH - 1 at that point.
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

      // Heartbeat — comment line so client onmessage is NOT triggered
      const heartbeat = setInterval(() => {
        if (!aborted) {
          stream.writeln(": heartbeat").catch(() => {
            // client gone — abort handled below
          });
        }
      }, HEARTBEAT_MS);

      stream.onAbort(() => {
        aborted = true;
        clearInterval(heartbeat);
        unsubscribe();
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      });

      // Drain queue forever. Suspends in the Promise while idle; wakes when
      // publish() calls resolveNext or the stream is aborted.
      while (!aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            resolveNext = resolve;
          });
          continue;
        }
        const event = queue.shift()!;
        await stream.writeSSE({
          id: `${event.runId}:${event.seq}`,
          event: event.type,
          data: JSON.stringify(event),
        });
      }
    });
  });

  // ─── Per-project wildcard stream (run list view) ────────────────────────────
  // Emits RunSummaryUpdate objects only — NOT full RunEvents.
  // Clients use this to keep the run-list row statuses up to date without
  // subscribing to every individual run's event stream.

  app.get("/api/stream/projects/:projectId/runs/stream", (c) => {
    const projectId = c.req.param("projectId");

    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "resync",
        data: JSON.stringify({
          scope: "project",
          projectId,
          at: new Date().toISOString(),
        }),
      });

      let aborted = false;
      const queue: RunSummaryUpdate[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeProject(projectId, (summary) => {
        queue.push(summary);
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      });

      const heartbeat = setInterval(() => {
        if (!aborted) {
          stream.writeln(": heartbeat").catch(() => {});
        }
      }, HEARTBEAT_MS);

      stream.onAbort(() => {
        aborted = true;
        clearInterval(heartbeat);
        unsubscribe();
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      });

      while (!aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            resolveNext = resolve;
          });
          continue;
        }
        const summary = queue.shift()!;
        // Project-level summary events use run.summary.updated event name (API contract)
        await stream.writeSSE({
          id: `${summary.projectId}:${summary.runId}:${summary.updatedAt}`,
          event: "run.summary.updated",
          data: JSON.stringify(summary),
        });
      }
    });
  });
}
