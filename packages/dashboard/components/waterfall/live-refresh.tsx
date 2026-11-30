"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

interface LiveRefreshProps {
  /** Polling interval in ms. Defaults to 3000 (3s). */
  interval?: number;
  /**
   * If set, stop refreshing once the trace is complete (has a session.end span).
   * Pass the current trace's `endedAt` — if truthy, we consider the session done.
   */
  traceEndedAt?: Date | string | null;
  /** Show a small indicator chip in the corner. */
  showIndicator?: boolean;
}

/**
 * Live trace refresh. Triggers a server-component re-render every `interval`
 * while the trace is still streaming. Stops once `traceEndedAt` is set (session
 * has ended). Safe to mount on any trace detail page.
 *
 * Uses router.refresh() which re-runs the enclosing server component's data
 * fetch without a full page reload. The browser's in-memory UI state is
 * preserved (tooltip open state, scroll position, etc.).
 */
export function LiveRefresh({
  interval = 3000,
  traceEndedAt,
  showIndicator = true,
}: LiveRefreshProps) {
  const router = useRouter();
  const [tick, setTick] = useState(0);
  const isComplete = Boolean(traceEndedAt);

  useEffect(() => {
    if (isComplete) return;

    const id = window.setInterval(() => {
      router.refresh();
      setTick((t) => t + 1);
    }, interval);

    return () => window.clearInterval(id);
  }, [router, interval, isComplete]);

  if (!showIndicator) return null;

  return (
    <div
      className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full bg-zinc-900/95 border border-zinc-800 px-3 py-1.5 text-xs backdrop-blur-sm shadow-lg"
      role="status"
      aria-live="polite"
    >
      {isComplete ? (
        <>
          <span
            className="inline-block h-2 w-2 rounded-full bg-zinc-500"
            aria-hidden="true"
          />
          <span className="text-zinc-400">Session ended</span>
        </>
      ) : (
        <>
          <span
            className="relative inline-block h-2 w-2"
            aria-hidden="true"
          >
            <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-60" />
            <span className="absolute inset-0 rounded-full bg-emerald-400" />
          </span>
          <span className="text-zinc-300 tabular-nums">
            Live — refreshing every {Math.round(interval / 1000)}s
          </span>
          <span className="text-zinc-600 tabular-nums ml-1">#{tick}</span>
        </>
      )}
    </div>
  );
}
