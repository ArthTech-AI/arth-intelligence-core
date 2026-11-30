"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import type { SessionSnapshot } from "@/lib/queries";

interface LiveSessionPollerProps {
  /** Initial server-rendered sessions */
  initialSessions: SessionSnapshot[];
  /** Project path for the polling endpoint */
  projectPath: string;
  /** Render function receiving the latest session list and optional error state */
  children: (sessions: SessionSnapshot[], pollError: boolean) => React.ReactNode;
}

const ERROR_THRESHOLD = 3; // consecutive failures before surfacing error

/**
 * Client component that polls /api/live-sessions for real-time session updates.
 *
 * - Polls every 3s when active sessions exist, every 10s otherwise
 * - Pauses when tab is hidden
 * - Immediate refresh on tab focus
 * - Surfaces a poll error indicator after 3 consecutive failures
 */
export function LiveSessionPoller({
  initialSessions,
  projectPath,
  children,
}: LiveSessionPollerProps) {
  const [sessions, setSessions] = useState<SessionSnapshot[]>(initialSessions);
  const [pollError, setPollError] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasActiveRef = useRef(
    initialSessions.some((s) => s.status === "active" || s.status === "idle"),
  );
  const mountedRef = useRef(true);
  const consecutiveErrorsRef = useRef(0);

  const fetchSessions = useCallback(async () => {
    if (!mountedRef.current) return;
    try {
      const url = `/api/live-sessions?project=${encodeURIComponent(projectPath)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { sessions: SessionSnapshot[] };
      if (!mountedRef.current) return;

      // Never replace existing sessions with empty — prevents flash during refreshes
      if (data.sessions.length === 0) {
        consecutiveErrorsRef.current = 0;
        setPollError(false);
        return;
      }

      consecutiveErrorsRef.current = 0;
      setPollError(false);
      setSessions(data.sessions);
      hasActiveRef.current = data.sessions.some(
        (s) => s.status === "active" || s.status === "idle",
      );
    } catch {
      if (!mountedRef.current) return;
      consecutiveErrorsRef.current += 1;
      if (consecutiveErrorsRef.current >= ERROR_THRESHOLD) {
        setPollError(true);
      }
    }
  }, [projectPath]);

  const scheduleNext = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!mountedRef.current) return;
    if (document.visibilityState === "hidden") return; // paused

    const interval = hasActiveRef.current ? 3000 : 10000;
    timerRef.current = setTimeout(async () => {
      await fetchSessions();
      scheduleNext();
    }, interval);
  }, [fetchSessions]);

  useEffect(() => {
    mountedRef.current = true;

    // Start polling
    scheduleNext();

    function handleVisibility() {
      if (document.visibilityState === "visible") {
        // Tab became visible — immediate fetch + resume polling
        fetchSessions().then(scheduleNext);
      } else {
        // Tab hidden — pause
        if (timerRef.current) clearTimeout(timerRef.current);
      }
    }

    function handleFocus() {
      // Immediate refresh on focus
      fetchSessions().then(scheduleNext);
    }

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);

    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
    };
  }, [fetchSessions, scheduleNext]);

  return <>{children(sessions, pollError)}</>;
}
