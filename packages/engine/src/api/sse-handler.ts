/**
 * SSE handler — streams ArthEvent updates to dashboard clients.
 *
 * M2.1 (#56): exposes two routes via Hono streamSSE:
 *   GET /api/stream/sessions       — wildcard subscription (sessions list view)
 *   GET /api/stream/sessions/:id   — per-session subscription (detail view)
 *
 * Each event becomes one SSE message:
 *   id:    monotonic per-session seq (used for Last-Event-ID reconnect)
 *   event: ArthEvent.type (e.g., 'span.added')
 *   data:  JSON-serialized ArthEvent
 *
 * Heartbeat: a `: heartbeat` comment line every 25s keeps proxies + load
 * balancers from killing idle connections (most cap at 30-60s). Comments
 * don't fire client `onmessage` so they're invisible to consumers.
 *
 * Last-Event-ID: v1 emits a single `resync` event with the current seq
 * number ONLY when the client sent a Last-Event-ID header — i.e. only on a
 * reconnect that may have missed events (#252: emitting it unconditionally
 * on every fresh connect was a needless extra message on the hot path where
 * most connects are first-time, not reconnects). The client refetches and
 * resumes the stream. Full delta replay (buffer last N events per session,
 * replay from Last-Event-ID) is deferred to M2.2 once we have data on
 * reconnect frequency.
 */

import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ArthEvent, ArthEventBus } from "./sse-bus.js";
import { getEventBus } from "./sse-bus.js";

const HEARTBEAT_MS = 25_000;

/**
 * Register SSE routes on the given Hono app.
 *
 * The bus is injectable so tests can pass an isolated ArthEventBus. In the
 * server bootstrap path, the singleton from getEventBus() is used.
 */
export function registerSseRoutes(app: Hono, bus: ArthEventBus = getEventBus()): void {
  app.get("/api/stream/sessions", (c) => {
    const lastEventId = c.req.header("Last-Event-ID") ?? null;

    return streamSSE(c, async (stream) => {
      // Resync hint — only on reconnect (client sent Last-Event-ID), since
      // that's the only case where events may have been missed. A fresh
      // connect already has the initial snapshot from server-rendered HTML,
      // so skip the extra message (#252).
      if (lastEventId) {
        await stream.writeSSE({
          event: "resync",
          data: JSON.stringify({ scope: "all", lastEventId, at: new Date().toISOString() }),
        });
      }

      let aborted = false;
      const queue: ArthEvent[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeAll((event) => {
        queue.push(event);
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          r();
        }
      });

      // Heartbeat — written as a comment so it doesn't trigger client onmessage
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

      // Drain the queue forever. await new Promise() suspends until the
      // subscriber calls resolveNext() (a new event is queued) or the stream
      // is aborted.
      while (!aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            resolveNext = resolve;
          });
          continue;
        }
        const event = queue.shift()!;
        await stream.writeSSE({
          id: `${event.sessionId}:${event.seq}`,
          event: event.type,
          data: JSON.stringify(event),
        });
      }
    });
  });

  app.get("/api/stream/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const lastEventId = c.req.header("Last-Event-ID") ?? null;

    return streamSSE(c, async (stream) => {
      // Resync hint — only on reconnect (client sent Last-Event-ID); see the
      // wildcard route above for why (#252).
      if (lastEventId) {
        await stream.writeSSE({
          event: "resync",
          data: JSON.stringify({
            scope: "session",
            sessionId,
            currentSeq: bus.currentSeq(sessionId),
            lastEventId,
            at: new Date().toISOString(),
          }),
        });
      }

      let aborted = false;
      const queue: ArthEvent[] = [];
      let resolveNext: (() => void) | null = null;

      const unsubscribe = bus.subscribeSession(sessionId, (event) => {
        queue.push(event);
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
        const event = queue.shift()!;
        await stream.writeSSE({
          id: `${event.sessionId}:${event.seq}`,
          event: event.type,
          data: JSON.stringify(event),
        });
      }
    });
  });
}
