/**
 * useSessionStream — subscribe to session updates via the shared SSE
 * connection (M2.2 / #56, collapsed onto one connection per browser by #252).
 *
 * Wraps the shared connection (see shared-event-source.ts) with:
 *   - Per-session filtering: every ArthEvent carries `sessionId`; this hook
 *     just filters the shared wildcard stream instead of opening its own
 *     `/api/stream/sessions/:id` connection. Unscoped signals (e.g. `resync`,
 *     which carries no sessionId) pass through to every subscriber.
 *   - rAF-batched event delivery (callbacks coalesced per animation frame
 *     so a 200-span burst becomes one DOM update, not 200)
 *   - Status (`idle|connecting|open|fallback`) mirrors the shared connection,
 *     which the elected leader tab owns and rebroadcasts.
 *
 * The hook is intentionally generic: it doesn't know what to do with events.
 * Caller passes onEvent (typically `router.refresh()` for RSC pages, or a
 * setState reducer for client-rendered cells).
 *
 * Engine side: see packages/engine/src/api/sse-handler.ts (M2.1).
 * Connection sharing: see lib/shared-event-source.ts (#252).
 */

"use client";

import { useEffect, useRef, useState } from "react";
import { subscribeSharedStream, type SharedArthEvent } from "./shared-event-source";

export type StreamStatus = "idle" | "connecting" | "open" | "fallback";

/** Synthetic sessionId used by useAllSessionsStream — matches every event. */
const WILDCARD = "*";

interface UseSessionStreamOpts {
  /** Session UUID to subscribe to. Pass `null` to disable the stream. */
  sessionId: string | null;
  /** Called once per event. rAF-batched: at most one call per animation frame. */
  onEvent: () => void;
  /** Override the stream URL builder (tests). Default: /api/stream/sessions */
  url?: (sessionId: string) => string;
  /** Override EventSource constructor (tests inject a mock). */
  eventSourceCtor?: typeof EventSource;
  /** Override BroadcastChannel constructor (tests / cross-tab sharing). */
  broadcastChannelCtor?: typeof BroadcastChannel;
  /** Override navigator.locks (tests / leader election). */
  locks?: Parameters<typeof subscribeSharedStream>[0]["locks"];
}

/** Permissive match: events without a sessionId (e.g. resync) reach everyone. */
function matchesSession(sid: string, event: SharedArthEvent): boolean {
  if (sid === WILDCARD) return true;
  if (event.sessionId === undefined) return true;
  return event.sessionId === sid;
}

export function useSessionStream(opts: UseSessionStreamOpts): StreamStatus {
  const { sessionId, onEvent, url, eventSourceCtor, broadcastChannelCtor, locks } = opts;
  const [status, setStatus] = useState<StreamStatus>("idle");
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!sessionId) {
      setStatus("idle");
      return;
    }
    // Local non-null capture so closures below can use without re-narrowing.
    const sid: string = sessionId;
    const target = (url ?? defaultUrl)(sid);

    let pendingFrame: number | null = null;
    let pendingEventCount = 0;

    function flushPending() {
      pendingFrame = null;
      if (pendingEventCount === 0) return;
      pendingEventCount = 0;
      try {
        onEventRef.current();
      } catch {
        // swallow — caller logging is its responsibility
      }
    }

    function scheduleEvent() {
      pendingEventCount++;
      if (pendingFrame !== null) return;
      // Use rAF when available, fall back to setTimeout(0) in non-DOM tests.
      if (typeof requestAnimationFrame !== "undefined") {
        pendingFrame = requestAnimationFrame(flushPending) as unknown as number;
      } else {
        pendingFrame = setTimeout(flushPending, 0) as unknown as number;
      }
    }

    const unsubscribe = subscribeSharedStream({
      url: target,
      eventSourceCtor,
      broadcastChannelCtor,
      locks,
      onStatus: (s) => setStatus(s),
      onEvent: (event) => {
        if (!matchesSession(sid, event)) return;
        scheduleEvent();
      },
    });

    return () => {
      unsubscribe();
      if (pendingFrame !== null) {
        if (typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(pendingFrame as unknown as number);
        } else {
          clearTimeout(pendingFrame as unknown as number);
        }
      }
      setStatus("idle");
    };
  }, [sessionId, url, eventSourceCtor, broadcastChannelCtor, locks]);

  return status;
}

function defaultUrl(_sessionId: string): string {
  return "/api/stream/sessions";
}

// ─── Wildcard variant — all sessions (M2.3 / #56) ────────────────────────────

interface UseAllSessionsStreamOpts {
  /** Set false to disable the stream (e.g., when tab not on the list page). */
  enabled: boolean;
  /** Called once per event. rAF-batched: at most one call per animation frame. */
  onEvent: () => void;
  /** Override the stream URL (tests). Default: /api/stream/sessions */
  url?: string;
  /** Override EventSource constructor (tests inject a mock). */
  eventSourceCtor?: typeof EventSource;
  /** Override BroadcastChannel constructor (tests / cross-tab sharing). */
  broadcastChannelCtor?: typeof BroadcastChannel;
  /** Override navigator.locks (tests / leader election). */
  locks?: Parameters<typeof subscribeSharedStream>[0]["locks"];
}

/**
 * Subscribe to /api/stream/sessions (wildcard — all sessions).
 *
 * Same shared connection and rAF-batched delivery as `useSessionStream`, but
 * scoped to the list view (sessions index, fleet view) which doesn't have a
 * single sessionId. Re-uses the same hook internals via a synthetic sessionId
 * string `*` so we don't fork the implementation.
 */
export function useAllSessionsStream(opts: UseAllSessionsStreamOpts): StreamStatus {
  const { enabled, onEvent, url, eventSourceCtor, broadcastChannelCtor, locks } = opts;
  return useSessionStream({
    sessionId: enabled ? WILDCARD : null,
    onEvent,
    url: () => url ?? "/api/stream/sessions",
    eventSourceCtor,
    broadcastChannelCtor,
    locks,
  });
}
