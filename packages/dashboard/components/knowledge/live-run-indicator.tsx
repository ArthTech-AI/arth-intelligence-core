"use client";

/**
 * LiveRunIndicator — subscribes to the per-project SSE stream and shows a
 * subtle "Run in progress — updating live" indicator when a calibrate or
 * planning run is active for this project. Also triggers a debounced
 * router.refresh() on every run-summary event so the server component above
 * re-fetches without a full page reload.
 *
 * Accepts `eventSourceCtor` and `onRefresh` for test injection.
 */

import { useProjectRunsStream, type UseProjectRunsStreamOptions } from "@/lib/use-project-runs-stream";

type Props = Omit<UseProjectRunsStreamOptions, "onRefresh"> & {
  onRefresh?: () => void;
};

export function LiveRunIndicator({ projectId, eventSourceCtor, onRefresh }: Props) {
  const { hasActiveRun } = useProjectRunsStream({ projectId, eventSourceCtor, onRefresh });

  if (!hasActiveRun) return null;

  return (
    <div
      className="flex items-center gap-2 rounded-full border border-indigo-700/50 bg-indigo-950/60 px-3 py-1.5 text-xs text-indigo-300 backdrop-blur-sm"
      role="status"
      aria-live="polite"
    >
      {/* Pulsing dot */}
      <span className="relative flex h-2 w-2 flex-shrink-0" aria-hidden="true">
        <span className="absolute inset-0 animate-ping rounded-full bg-indigo-400 opacity-70" />
        <span className="absolute inset-0 rounded-full bg-indigo-300" />
      </span>
      Run in progress — updating live
    </div>
  );
}
