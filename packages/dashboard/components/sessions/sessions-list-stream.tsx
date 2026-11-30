/**
 * SessionsListStream — invisible client component that pipes wildcard SSE
 * events into router.refresh() for the /sessions list view (M2.3 / #56).
 *
 * Replaces <AutoRefresh intervalMs={15000} /> with sub-second updates via
 * the engine's /api/stream/sessions wildcard channel. Polling is kept as a
 * fallback that only runs when the SSE hook reports `fallback`.
 *
 * Render-free: returns a status indicator pill in the bottom-right corner
 * so users + ops can see whether the stream is active or fallback polling.
 */

"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAllSessionsStream } from "@/lib/use-session-stream";

const FALLBACK_POLL_INTERVAL_MS = 15_000;

export function SessionsListStream() {
  const router = useRouter();
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const status = useAllSessionsStream({
    enabled: true,
    onEvent: () => {
      if (mountedRef.current) router.refresh();
    },
  });

  const poll = useCallback(() => {
    if (!mountedRef.current) return;
    router.refresh();
  }, [router]);

  useEffect(() => {
    mountedRef.current = true;
    if (status === "fallback") {
      const tick = (): void => {
        poll();
        timerRef.current = setTimeout(tick, FALLBACK_POLL_INTERVAL_MS);
      };
      timerRef.current = setTimeout(tick, FALLBACK_POLL_INTERVAL_MS);
    } else if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [status, poll]);

  return (
    <div
      className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full bg-zinc-900/95 border border-zinc-800 px-3 py-1.5 text-xs backdrop-blur-sm shadow-lg"
      role="status"
      aria-live="polite"
    >
      <span className="relative inline-block h-2 w-2" aria-hidden="true">
        <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-60" />
        <span className="absolute inset-0 rounded-full bg-emerald-400" />
      </span>
      <span className="text-zinc-300">
        {status === "open"
          ? "Live — streaming"
          : status === "connecting"
            ? "Live — connecting…"
            : status === "fallback"
              ? `Live — polling every ${FALLBACK_POLL_INTERVAL_MS / 1000}s (stream unavailable)`
              : "Live"}
      </span>
    </div>
  );
}
