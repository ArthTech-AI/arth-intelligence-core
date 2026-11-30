"use client";

import type { SessionSegmentRow } from "@/lib/sessions-shared";
import {
  formatSegmentDuration,
  formatSegmentCost,
  formatBoundaryReason,
  describeBoundaryReason,
} from "@/lib/sessions-shared";
import { Timestamp } from "@/components/shared/timestamp";
import { AnimatedNumber } from "@/components/shared/animated-number";
import { LifecycleChip } from "./lifecycle-chip";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Boundary reason badge ────────────────────────────────────────────────────

interface BoundaryBadgeProps {
  reason: string;
}

function BoundaryBadge({ reason }: BoundaryBadgeProps) {
  const colorMap: Record<string, string> = {
    session_start: "bg-sky-500/10 border-sky-500/20 text-sky-400",
    idle_gap: "bg-zinc-500/10 border-zinc-500/20 text-zinc-400",
    pr_complete: "bg-emerald-500/10 border-emerald-500/20 text-emerald-400",
    context_restart: "bg-amber-500/10 border-amber-500/20 text-amber-400",
    session_end: "bg-violet-500/10 border-violet-500/20 text-violet-400",
    manual: "bg-indigo-500/10 border-indigo-500/20 text-indigo-400",
  };
  const cls = colorMap[reason] ?? "bg-zinc-500/10 border-zinc-500/20 text-zinc-400";
  // M3.1 (#53) — every boundary badge gets a tooltip explaining what the
  // reason means. Native `title` is keyboard-accessible (focus/long-press)
  // and zero-dep; richer popover deferred to a follow-up.
  const tooltip = describeBoundaryReason(reason);

  return (
    <span
      title={tooltip}
      aria-label={`Boundary: ${formatBoundaryReason(reason)}. ${tooltip}`}
      className={`inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] ${cls}`}
    >
      {formatBoundaryReason(reason)}
    </span>
  );
}

// ─── Segment card ─────────────────────────────────────────────────────────────

export interface SegmentCardProps {
  segment: SessionSegmentRow;
}

export function SegmentCard({ segment }: SegmentCardProps) {
  const isManual = segment.manualOverride === 1;

  return (
    <div
      className="flex items-center gap-4 px-4 py-2.5 hover:bg-zinc-800/50 transition-colors duration-100 border-b border-zinc-800/40 last:border-0 cursor-pointer group focus:outline-none focus:ring-1 focus:ring-inset focus:ring-indigo-500/20"
      data-testid="segment-card"
      tabIndex={0}
      role="listitem"
      aria-label={`Segment ${segment.segmentIdx}, ${formatSegmentDuration(segment.durationMs)}`}
    >
      {/* Index */}
      <div className="flex-shrink-0 flex flex-col items-center w-6">
        <span className="num text-[10px] font-mono text-zinc-500">
          {segment.segmentIdx}
        </span>
      </div>

      {/* Time range */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <Timestamp date={segment.startedAt} className="num text-xs text-zinc-400" />
          <span className="text-zinc-700 text-xs">→</span>
          {segment.endedAt ? (
            <Timestamp date={segment.endedAt} className="num text-xs text-zinc-400" />
          ) : (
            <span className="num text-xs text-zinc-400">open</span>
          )}
        </div>

        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
          <BoundaryBadge reason={segment.boundaryReason} />
          {/* M3.1 (#53): three-state live indicator. Replaces the prior binary
              live/closed pulse with explicit signal for the 'open but quiet'
              middle state and the 'open but past idle threshold' crashed state. */}
          <LifecycleChip segment={segment} />
          {isManual && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] bg-indigo-500/10 border-indigo-500/20 text-indigo-400">
              manual
            </span>
          )}
          {segment.dominantSkill && (
            <span className="text-[10px] text-zinc-500">
              {segment.dominantSkill}
            </span>
          )}
        </div>
      </div>

      {/* Stats */}
      <div className="hidden sm:flex items-center gap-6 flex-shrink-0">
        <span className="num text-[10px] text-zinc-500 text-right w-16">
          <AnimatedNumber
            value={segment.spanCount}
            format={(n) => `${n} span${n !== 1 ? "s" : ""}`}
          />
        </span>
        <span className="num text-[10px] text-zinc-400 text-right w-16">
          {formatSegmentDuration(segment.durationMs)}
        </span>
        <span className="num text-[10px] text-amber-400/80 text-right w-12">
          <LegacyCost>{formatSegmentCost(segment.costUsd)}</LegacyCost>
        </span>
      </div>

      {/* Arrow */}
      <span className="text-zinc-700 group-hover:text-zinc-400 transition-colors text-xs flex-shrink-0">
        →
      </span>
    </div>
  );
}
