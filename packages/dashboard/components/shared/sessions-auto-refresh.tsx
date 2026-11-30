"use client";

/**
 * SessionsAutoRefresh — SSE-driven router.refresh() with adaptive polling fallback.
 *
 * Drop-in replacement for <AutoRefresh> on pages that show session data.
 * Primary path: subscribes to the wildcard /api/stream/sessions SSE stream and
 * calls router.refresh() debounced 500ms on any session event (<500ms ingest→UI).
 * Fallback path: when SSE is in fallback mode (3 consecutive failures), falls back
 * to polling at `fallbackMs`. When SSE is healthy (open), polls at 30s so we still
 * catch any missed events without hammering the server.
 *
 * Usage:
 *   <SessionsAutoRefresh fallbackMs={5000} />
 *   // replaces <AutoRefresh intervalMs={5000} /> on SSE-capable pages
 *
 * Flag-invariant note: this component is ONLY added to flag-ON paths. Flag-OFF
 * paths keep the original <AutoRefresh> untouched (HARD INVARIANT).
 */

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAllSessionsStream } from "@/lib/use-session-stream";

const SSE_HEALTHY_POLL_MS = 30_000;
const DEBOUNCE_MS = 500;

export function SessionsAutoRefresh({ fallbackMs = 5000 }: { fallbackMs?: number }) {
  const router = useRouter();
  const pendingRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track if the component is still mounted.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingRef.current) clearTimeout(pendingRef.current);
    };
  }, []);

  // Debounced refresh — collapses a burst of events into one RSC reload.
  const debouncedRefresh = useCallback(() => {
    if (pendingRef.current) clearTimeout(pendingRef.current);
    pendingRef.current = setTimeout(() => {
      if (mountedRef.current) router.refresh();
    }, DEBOUNCE_MS);
  }, [router]);

  const sseStatus = useAllSessionsStream({
    enabled: true,
    onEvent: debouncedRefresh,
  });

  // Adaptive polling fallback — slow while SSE is healthy, fast on fallback.
  const pollMs = sseStatus === "fallback" ? fallbackMs : SSE_HEALTHY_POLL_MS;
  const pollMsRef = useRef(pollMs);
  pollMsRef.current = pollMs;

  useEffect(() => {
    function getInterval(): number {
      if (document.visibilityState === "hidden") return 0;
      if (!document.hasFocus()) return Math.max(pollMsRef.current, 30_000);
      return pollMsRef.current;
    }

    let timer: ReturnType<typeof setInterval> | null = null;

    function schedule() {
      if (timer) clearInterval(timer);
      const ms = getInterval();
      if (ms === 0) return;
      timer = setInterval(() => {
        if (mountedRef.current) router.refresh();
      }, ms);
    }

    schedule();

    function handleVisibility() {
      schedule();
    }
    function handleFocus() {
      if (mountedRef.current) router.refresh();
      schedule();
    }

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleVisibility);

    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleVisibility);
    };
  }, [router, pollMs]);

  return null;
}
