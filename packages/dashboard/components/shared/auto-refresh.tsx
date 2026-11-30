"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

/**
 * Invisible client component that auto-refreshes the page's server components
 * on a fixed interval. Uses Next.js router.refresh() which re-runs RSC
 * without a full browser reload — seamless data updates.
 *
 * Smart refresh: pauses when tab is hidden, slows to 30s when window unfocused.
 */
export function AutoRefresh({ intervalMs = 10000 }: { intervalMs?: number }) {
  const router = useRouter();
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    function getInterval(): number {
      if (document.visibilityState === "hidden") return 0; // paused
      if (!document.hasFocus()) return 30000; // slow when unfocused
      return intervalMs;
    }

    function scheduleRefresh() {
      if (timerRef.current) clearInterval(timerRef.current);
      const ms = getInterval();
      if (ms === 0) return; // paused — will resume on visibility change
      timerRef.current = setInterval(() => {
        router.refresh();
      }, ms);
    }

    // Initial schedule
    scheduleRefresh();

    // Re-schedule on visibility/focus changes
    function handleVisibility() {
      scheduleRefresh();
    }
    function handleFocus() {
      // Immediate refresh when regaining focus, then reschedule
      router.refresh();
      scheduleRefresh();
    }

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleVisibility);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleVisibility);
    };
  }, [router, intervalMs]);

  return null;
}
