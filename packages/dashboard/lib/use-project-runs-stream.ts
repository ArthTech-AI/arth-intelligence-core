"use client";

/**
 * useProjectRunsStream — subscribes to the per-project run SSE stream
 * (/api/stream/projects/[projectId]/runs/stream) and debounces a refresh
 * callback on every `run.summary.updated` event.
 *
 * Design principles:
 *  - NO polling — SSE only. If the stream is unavailable the hook is a no-op.
 *  - Debounced at DEBOUNCE_MS so rapid phase transitions produce one refresh.
 *  - Exponential backoff on connection errors (capped at ~8s).
 *  - Accepts an optional `eventSourceCtor` for testability (no real network).
 *  - Accepts an optional `onRefresh` callback (defaults to router.refresh()).
 */

import { useEffect, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";

export const DEBOUNCE_MS = 750;

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;

const ACTIVE_STATUSES = new Set(["running", "queued", "awaiting_user"]);

interface SummaryEvent {
  projectId?: string;
  runId?: string;
  status?: string;
  updatedAt?: string;
}

export interface UseProjectRunsStreamResult {
  /** True when the SSE connection is open. */
  isConnected: boolean;
  /** True when at least one run for this project is in an active/running state. */
  hasActiveRun: boolean;
}

export interface UseProjectRunsStreamOptions {
  projectId: string;
  /** Override EventSource constructor — injected in tests to avoid real network. */
  eventSourceCtor?: typeof EventSource;
  /** Override the refresh callback — injected in tests instead of router.refresh(). */
  onRefresh?: () => void;
}

export function useProjectRunsStream({
  projectId,
  eventSourceCtor,
  onRefresh,
}: UseProjectRunsStreamOptions): UseProjectRunsStreamResult {
  const router = useRouter();
  const [isConnected, setIsConnected] = useState(false);
  const [hasActiveRun, setHasActiveRun] = useState(false);

  // Stable ref to whatever refresh fn we're using, updated each render.
  const refreshFnRef = useRef<() => void>(onRefresh ?? (() => router.refresh()));
  useEffect(() => {
    refreshFnRef.current = onRefresh ?? (() => router.refresh());
  });

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      refreshFnRef.current();
    }, DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    // Choose EventSource ctor; bail gracefully if unavailable (SSR or test env without mock).
    const Ctor: typeof EventSource | null =
      eventSourceCtor ?? (typeof EventSource !== "undefined" ? EventSource : null);
    if (!Ctor) return;

    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;

    function connect() {
      if (closed) return;

      const url = `/api/stream/projects/${encodeURIComponent(projectId)}/runs/stream`;
      let es: EventSource;
      try {
        es = new Ctor!(url);
      } catch {
        // Constructor threw (e.g. test env without mock) — graceful no-op.
        return;
      }

      es.addEventListener("open", () => {
        if (closed) { es.close(); return; }
        failures = 0;
        setIsConnected(true);
      });

      es.addEventListener("run.summary.updated", ((ev: MessageEvent) => {
        if (closed) return;
        try {
          const data = JSON.parse(ev.data) as SummaryEvent;
          if (data.status && ACTIVE_STATUSES.has(data.status)) {
            setHasActiveRun(true);
          } else if (data.status && !ACTIVE_STATUSES.has(data.status)) {
            // A terminal status arrived — may clear active indicator if no other runs.
            // Conservative: keep hasActiveRun true until the next refresh resolves it.
          }
          scheduleRefresh();
        } catch {
          // Ignore malformed SSE data.
        }
      }) as EventListener);

      es.addEventListener("error", () => {
        if (closed) return;
        es.close();
        setIsConnected(false);
        const delay = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)] ?? 8_000;
        failures++;
        reconnectTimer = setTimeout(connect, delay);
      });

      // Store for cleanup.
      esRef.current = es;
    }

    const esRef = { current: null as EventSource | null };
    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
      esRef.current?.close();
      esRef.current = null;
      setIsConnected(false);
    };
  }, [projectId, eventSourceCtor, scheduleRefresh]);

  return { isConnected, hasActiveRun };
}
