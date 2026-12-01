/**
 * SegmentRow — slim segment entry for the Traces tab hierarchy view.
 *
 * Renders a single SegmentWithTraces inside a session accordion. Reuses the
 * same boundary-badge colour map and formatting helpers as SegmentCard, but
 * accepts SegmentWithTraces (ISO-string timestamps) rather than
 * SessionSegmentRow (Date objects) so it works in a pure server-rendered
 * context without client-side Date serialisation issues.
 *
 * Each row ends with clickable trace-id chips that link to /traces/[traceId].
 */

import Link from "next/link";
import type { SegmentWithTraces } from "@/lib/traces-schema";
import { formatDuration, formatCost } from "@/lib/queries-traces";
import { formatBoundaryReason, describeBoundaryReason } from "@/lib/sessions-shared";
import { Timestamp } from "@/components/shared/timestamp";

// ─── Boundary badge (mirrors SegmentCard's colour map exactly) ─────────────────

const BOUNDARY_COLOR_MAP: Record<string, string> = {
  session_start: "bg-sky-500/10 border-sky-500/20 text-sky-400",
  idle_gap: "bg-zinc-500/10 border-zinc-500/20 text-zinc-400",
  pr_complete: "bg-emerald-500/10 border-emerald-500/20 text-emerald-400",
  context_restart: "bg-amber-500/10 border-amber-500/20 text-amber-400",
  session_end: "bg-violet-500/10 border-violet-500/20 text-violet-400",
  manual: "bg-indigo-500/10 border-indigo-500/20 text-indigo-400",
};

function BoundaryBadge({ reason }: { reason: string }) {
  const cls = BOUNDARY_COLOR_MAP[reason] ?? "bg-zinc-500/10 border-zinc-500/20 text-zinc-400";
  return (
    <span
      title={describeBoundaryReason(reason)}
      aria-label={`Boundary: ${formatBoundaryReason(reason)}. ${describeBoundaryReason(reason)}`}
      className={`inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] ${cls}`}
    >
      {formatBoundaryReason(reason)}
    </span>
  );
}

// ─── Live indicator ────────────────────────────────────────────────────────────
// An open segment is only "Live" while its session is live by the Hub's rule
// (open AND a span within the last 2 minutes, computed by SessionTreeRow and
// passed in). Without the window, a session whose SessionEnd never closed the
// segment read "Live" until the 12-minute idle reconciler ran (#296).

function LifecycleIndicator({ segment, sessionLive }: { segment: SegmentWithTraces; sessionLive: boolean }) {
  if (segment.endedAt !== null || !sessionLive) return null;
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border bg-emerald-500/10 border-emerald-500/20 text-emerald-400">
      <span className="relative inline-block h-1.5 w-1.5" aria-hidden="true">
        <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-60" />
        <span className="absolute inset-0 rounded-full bg-emerald-500" />
      </span>
      <span className="text-[10px] uppercase tracking-wider">Live</span>
    </span>
  );
}

// ─── Trace-id chip ─────────────────────────────────────────────────────────────

function TraceChip({ traceId }: { traceId: string }) {
  return (
    <Link
      href={`/traces/${traceId}`}
      className="inline-flex items-center px-1.5 py-0.5 rounded-sm border border-indigo-500/20 bg-indigo-500/10 text-[10px] font-mono text-indigo-400 hover:bg-indigo-500/20 hover:border-indigo-500/40 transition-colors focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
      aria-label={`View trace ${traceId}`}
      title={traceId}
    >
      #{traceId.slice(0, 8)}
    </Link>
  );
}

// ─── SegmentRow ────────────────────────────────────────────────────────────────

export interface SegmentRowProps {
  segment: SegmentWithTraces;
  totalSegments: number;
  /** The owning session is live by the Hub's 2-minute rule (SessionTreeRow). */
  sessionLive?: boolean;
}

export function SegmentRow({ segment, totalSegments, sessionLive = false }: SegmentRowProps) {
  return (
    <div
      className="px-4 py-2.5 border-b border-zinc-800/40 last:border-0 bg-zinc-900/40"
      data-testid="segment-row"
      role="listitem"
      aria-label={`Segment ${segment.segmentIdx} of ${totalSegments}`}
    >
      {/* Top line: index + time range + lifecycle + boundary */}
      <div className="flex items-center gap-3 flex-wrap">
        <span className="num text-[10px] font-mono text-zinc-600 flex-shrink-0 w-5 text-right">
          {segment.segmentIdx}
        </span>

        <div className="flex items-center gap-1.5 text-[10px] text-zinc-500 min-w-0">
          <Timestamp date={segment.startedAt} className="num text-zinc-400" />
          <span className="text-zinc-700">→</span>
          {segment.endedAt ? (
            <Timestamp date={segment.endedAt} className="num text-zinc-400" />
          ) : (
            <span className="num text-zinc-400">open</span>
          )}
        </div>

        <LifecycleIndicator segment={segment} sessionLive={sessionLive} />
        <BoundaryBadge reason={segment.boundaryReason} />

        {segment.manualOverride && (
          <span className="inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] bg-indigo-500/10 border-indigo-500/20 text-indigo-400">
            manual
          </span>
        )}
      </div>

      {/* Stats row */}
      <div className="mt-1.5 flex items-center gap-4 flex-wrap pl-8">
        <span className="num text-[10px] text-zinc-600">
          {segment.spanCount} span{segment.spanCount !== 1 ? "s" : ""}
        </span>
        <span className="num text-[10px] text-zinc-500">
          {formatDuration(segment.durationMs)}
        </span>
        <span className="num text-[10px] text-amber-400/70">
          {formatCost(segment.costUsd)}
        </span>
        {segment.dominantSkill && (
          <span className="text-[10px] text-zinc-600">{segment.dominantSkill}</span>
        )}
      </div>

      {/* Trace chips */}
      {segment.traceIds.length > 0 && (
        <div
          className="mt-2 pl-8 flex items-center gap-1.5 flex-wrap"
          aria-label={`Traces in segment ${segment.segmentIdx}`}
        >
          <span className="text-[10px] text-zinc-700 uppercase tracking-wider mr-1">
            Traces
          </span>
          {segment.traceIds.map((tid) => (
            <TraceChip key={tid} traceId={tid} />
          ))}
        </div>
      )}
    </div>
  );
}
