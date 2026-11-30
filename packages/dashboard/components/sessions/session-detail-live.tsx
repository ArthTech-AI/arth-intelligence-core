"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { SessionSegmentRow } from "@/lib/sessions-shared";
import { isSegmentLive } from "@/lib/sessions-shared";
import { useSessionStream } from "@/lib/use-session-stream";
import { SegmentList } from "./segment-list";
import { ResetManualButton } from "./reset-manual-button";

// ─── SessionDetailLive ────────────────────────────────────────────────────────

export interface SessionDetailLiveProps {
  sessionId: string;
  initialSegments: SessionSegmentRow[];
}

// Polling fallback cadence — only used when SSE drops past its retry budget.
// SSE is the primary live channel.
const FALLBACK_POLL_INTERVAL_MS = 15_000;

// #253: router.refresh() here reruns the session's full-span DAG scan
// server-side. The hook batches per rAF frame, but a sustained SSE burst can
// still fire a refresh on every frame; throttle so a burst collapses into at
// most one refresh per window instead of repeatedly re-running the scan.
const REFRESH_THROTTLE_MS = 2_000;

export function SessionDetailLive({ sessionId, initialSegments }: SessionDetailLiveProps) {
  const router = useRouter();
  const [segments, setSegments] = useState<SessionSegmentRow[]>(initialSegments);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const lastRefreshAt = useRef(0);
  const pendingTrailing = useRef<ReturnType<typeof setTimeout> | null>(null);

  const latestSegment = segments[segments.length - 1] ?? null;
  const live = latestSegment ? isSegmentLive(latestSegment) : false;
  const hasManualOverrides = segments.some((s) => s.manualOverride === 1);

  const throttledRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    const now = Date.now();
    const elapsed = now - lastRefreshAt.current;
    if (elapsed >= REFRESH_THROTTLE_MS) {
      lastRefreshAt.current = now;
      router.refresh();
      return;
    }
    if (pendingTrailing.current) return;
    pendingTrailing.current = setTimeout(() => {
      pendingTrailing.current = null;
      if (!mountedRef.current) return;
      lastRefreshAt.current = Date.now();
      router.refresh();
    }, REFRESH_THROTTLE_MS - elapsed);
  }, [router]);

  // M2.2 (#56) — SSE primary. The hook delivers an rAF-batched callback per
  // burst; throttledRefresh further coalesces sustained bursts to one
  // refresh per REFRESH_THROTTLE_MS instead of one per animation frame.
  const streamStatus = useSessionStream({
    sessionId: live ? sessionId : null,
    onEvent: throttledRefresh,
  });

  const poll = useCallback(async () => {
    if (!mountedRef.current || !live) return;
    router.refresh();
  }, [router, live]);

  const scheduleNext = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!mountedRef.current || !live) return;
    timerRef.current = setTimeout(async () => {
      await poll();
      scheduleNext();
    }, FALLBACK_POLL_INTERVAL_MS);
  }, [poll, live]);

  // Update local state when server refreshes propagate new initialSegments
  useEffect(() => {
    setSegments(initialSegments);
  }, [initialSegments]);

  // Polling fallback — only runs while the SSE hook reports "fallback" status.
  // SSE-open or connecting paths leave the timer untouched (no double refresh).
  useEffect(() => {
    mountedRef.current = true;
    if (live && streamStatus === "fallback") scheduleNext();
    else if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      if (pendingTrailing.current) clearTimeout(pendingTrailing.current);
    };
  }, [live, streamStatus, scheduleNext]);

  return (
    <div className="space-y-4">
      {/* Controls row */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-500">
            {segments.length} segment{segments.length !== 1 ? "s" : ""}
          </span>
          {live && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-emerald-500/10 border border-emerald-500/20">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 pulse-dot" />
              <span className="text-[10px] text-emerald-400 uppercase tracking-wider">Live</span>
            </span>
          )}
        </div>
        <ResetManualButton
          sessionId={sessionId}
          hasManualOverrides={hasManualOverrides}
        />
      </div>

      {/* Segment list */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        {/* Column headers */}
        <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-b border-zinc-800 text-[9px] text-zinc-600 uppercase tracking-widest">
          <span className="w-6">#</span>
          <span className="flex-1">Time range</span>
          <span className="w-16 text-right">Spans</span>
          <span className="w-16 text-right">Duration</span>
          <span className="w-12 text-right">Cost</span>
          <span className="w-8" />
        </div>

        {segments.length === 0 ? (
          <div className="flex items-center justify-center py-10">
            <p className="text-xs text-zinc-500">No segments found for this session.</p>
          </div>
        ) : (
          <SegmentList sessionId={sessionId} segments={segments} />
        )}
      </div>

      {/* Live indicator — surfaces SSE vs fallback state for users + ops */}
      {live && (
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
            {streamStatus === "open"
              ? "Live — streaming"
              : streamStatus === "connecting"
                ? "Live — connecting…"
                : streamStatus === "fallback"
                  ? `Live — polling every ${FALLBACK_POLL_INTERVAL_MS / 1000}s (stream unavailable)`
                  : "Live"}
          </span>
        </div>
      )}
    </div>
  );
}
