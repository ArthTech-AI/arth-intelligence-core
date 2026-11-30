/**
 * LifecycleChip — three-state live indicator for a segment (M3.1 / #53).
 *
 *   live          green pulse  "A span landed in the last 60 seconds"
 *   idle          amber dot    "Open but no recent activity"
 *   stale-crashed red dot      "No spans for >12 min — likely crashed"
 *   ended         (renders nothing — caller shows boundary badge instead)
 *
 * Replaces the binary live/closed indicator with explicit signal for the
 * "open but quiet" middle state. Reduced-motion safe (no pulse animation
 * via prefers-reduced-motion hook).
 */

"use client";

import {
  classifySegmentLifecycle,
  describeLifecycle,
  type SessionSegmentRow,
} from "@/lib/sessions-shared";
import { useReducedMotion } from "@/lib/use-reduced-motion";

export interface LifecycleChipProps {
  segment: SessionSegmentRow;
}

const STATE_STYLES: Record<
  Exclude<ReturnType<typeof classifySegmentLifecycle>, "ended">,
  { dot: string; chip: string; label: string }
> = {
  live: {
    dot: "bg-emerald-500",
    chip: "bg-emerald-500/10 border-emerald-500/20 text-emerald-400",
    label: "Live",
  },
  idle: {
    dot: "bg-amber-500",
    chip: "bg-amber-500/10 border-amber-500/20 text-amber-400",
    label: "Idle",
  },
  "stale-crashed": {
    dot: "bg-rose-500",
    chip: "bg-rose-500/10 border-rose-500/20 text-rose-400",
    label: "Stale",
  },
};

export function LifecycleChip({ segment }: LifecycleChipProps) {
  const state = classifySegmentLifecycle(segment);
  const reduced = useReducedMotion();
  if (state === "ended") return null;
  const styles = STATE_STYLES[state];
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border ${styles.chip}`}
      title={describeLifecycle(state)}
      aria-label={`Segment status: ${styles.label}. ${describeLifecycle(state)}`}
    >
      <span className="relative inline-block h-1.5 w-1.5" aria-hidden="true">
        {state === "live" && !reduced && (
          <span className={`absolute inset-0 rounded-full ${styles.dot} animate-ping opacity-60`} />
        )}
        <span className={`absolute inset-0 rounded-full ${styles.dot}`} />
      </span>
      <span className="text-[10px] uppercase tracking-wider">{styles.label}</span>
    </span>
  );
}
