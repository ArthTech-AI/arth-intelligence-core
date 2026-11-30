"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSessionStream } from "@/lib/use-session-stream";

// ─── SessionLiveRefresh (B4) ──────────────────────────────────────────────────
// Keeps the session detail view live while the session is ACTIVE: an SSE-driven
// router.refresh() (rAF-batched by the hook, so a 200-span burst = one refresh)
// plus a polling fallback if SSE drops. Renders nothing — pure side-effect. The
// narrative, cost, and DAG all re-fetch as new spans land, so an in-progress
// session fills in without a manual reload. Inert once the session completes.

// Poll cadence while live. SSE is the intended instant primary, but the session
// SSE route isn't wired cross-process yet (engine ingests in a separate process),
// so this poll is currently the live channel — kept tight for near-real-time.
// Bounded + only-while-active + stops on completion → scalable for this tool.
const FALLBACK_POLL_MS = 4_000;

// #253: router.refresh() on this page reruns the full session-agent-DAG scan
// server-side (every span, every trace) — expensive for a large live session.
// The hook already batches per animation frame, but a sustained SSE burst
// (many span.added events over several seconds) can still trigger a refresh
// on every frame, i.e. up to ~60 full-page re-renders/sec server-side. Throttle
// to at most one refresh per window so a burst collapses into a single refetch
// instead of hammering the server with the same expensive query repeatedly.
const REFRESH_THROTTLE_MS = 2_000;

export function SessionLiveRefresh({
  sessionId,
  active,
}: {
  sessionId: string;
  active: boolean;
}) {
  const router = useRouter();
  const mounted = useRef(true);
  const lastRefreshAt = useRef(0);
  const pendingTrailing = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingTrailing.current) clearTimeout(pendingTrailing.current);
    };
  }, []);

  const throttledRefresh = () => {
    if (!mounted.current) return;
    const now = Date.now();
    const elapsed = now - lastRefreshAt.current;
    if (elapsed >= REFRESH_THROTTLE_MS) {
      lastRefreshAt.current = now;
      router.refresh();
      return;
    }
    // Leading-edge already consumed recently — schedule one trailing refresh
    // so the LAST event in a burst is never silently dropped.
    if (pendingTrailing.current) return;
    pendingTrailing.current = setTimeout(() => {
      pendingTrailing.current = null;
      if (!mounted.current) return;
      lastRefreshAt.current = Date.now();
      router.refresh();
    }, REFRESH_THROTTLE_MS - elapsed);
  };

  // SSE primary — null sessionId disables the stream when not active.
  useSessionStream({
    sessionId: active ? sessionId : null,
    onEvent: throttledRefresh,
  });

  // Polling fallback — only while active.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => {
      if (mounted.current) router.refresh();
    }, FALLBACK_POLL_MS);
    return () => clearInterval(t);
  }, [active, router]);

  return null;
}
