/**
 * SessionTreeRow — collapsible session accordion for the Traces tab.
 *
 * Uses <details>/<summary> to stay a pure Server Component (no `"use client"`
 * needed for toggle behaviour). The `open` attribute controls the default
 * expanded state:
 *   - sessions with > 3 segments → collapsed by default (mirrors the
 *     session-narrative.tsx rule at line 93)
 *   - sessions with ≤ 3 segments → expanded by default
 *
 * Renders IdleGapDivider between consecutive segments whose gap > 0, using
 * ISO-string arithmetic so no Date objects cross the server/client boundary.
 */

import { Fragment } from "react";
import Link from "next/link";
import type { SessionWithSegmentsAndTraces } from "@/lib/traces-schema";
import { formatDuration, formatCost } from "@/lib/queries-traces";
import { Timestamp } from "@/components/shared/timestamp";
import { IdleGapDivider } from "@/components/sessions/idle-gap-divider";
import { SegmentRow } from "./segment-row";
import { StopPropagationLink } from "./stop-propagation-link";

// ─── Idle gap helper (ISO-string version) ─────────────────────────────────────

/**
 * Compute the idle gap between two segments using ISO strings.
 * Returns null if the previous segment is open, or if the gap is ≤ 0.
 */
function computeGapMs(prevEndedAt: string | null, nextStartedAt: string): number | null {
  if (!prevEndedAt) return null;
  const gap = new Date(nextStartedAt).getTime() - new Date(prevEndedAt).getTime();
  return gap > 0 ? gap : null;
}

// ─── Project name helper ──────────────────────────────────────────────────────

/**
 * Extract a customer-friendly project name from a project ID.
 * project_id is typically a filesystem path (e.g.
 *   "/home/dev/work/acme-app") — the basename ("acme-app") is the
 * meaningful identifier customers track.
 *
 * Returns null if input is null/empty so callers can fall back to session id.
 */
export function projectNameFromId(projectId: string | null | undefined): string | null {
  if (!projectId) return null;
  // Trim trailing slashes, then take the last segment.
  const trimmed = projectId.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  const name = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return name || null;
}

// ─── SessionTreeRow ────────────────────────────────────────────────────────────

export interface SessionTreeRowProps {
  session: SessionWithSegmentsAndTraces;
}

export function SessionTreeRow({ session }: SessionTreeRowProps) {
  // Mirror the default-collapse rule from session-narrative.tsx (line 93):
  //   > 3 segments → collapsed by default
  //   ≤ 3 segments → expanded by default
  const defaultOpen = session.totalSegments <= 3;

  // "Live" requires BOTH:
  //   1. No segment has explicitly closed (endedAt null)
  //   2. AND there's been span activity within the liveness window
  // Without (2), sessions whose hook never fired session.end (quick exit,
  // crash) showed "Live" forever. The 2-min window matches the engine
  // segmenter's idle-rotation default and the dashboard lifecycle "live"
  // bucket in deriveLifecycleState.
  const LIVENESS_WINDOW_MS = 2 * 60_000;
  const lastActivityMs = session.maxLastSpanAt
    ? new Date(session.maxLastSpanAt).getTime()
    : null;
  const isLive =
    session.endedAt === null &&
    lastActivityMs !== null &&
    Date.now() - lastActivityMs < LIVENESS_WINDOW_MS;

  return (
    <details
      open={defaultOpen}
      className="border-b border-zinc-800/40 last:border-0 group/session"
      data-testid="session-tree-row"
    >
      {/* Session summary row (always visible) */}
      <summary
        className="flex items-center gap-4 px-4 py-2.5 hover:bg-zinc-800/50 transition-colors duration-100 cursor-pointer list-none focus:outline-none focus:ring-1 focus:ring-inset focus:ring-indigo-500/20 select-none"
        aria-label={`Session ${session.sessionId.slice(0, 8)}, ${session.totalSegments} segment${session.totalSegments !== 1 ? "s" : ""}, ${session.totalTraces} trace${session.totalTraces !== 1 ? "s" : ""}`}
      >
        {/* Collapse chevron */}
        <span
          className="text-zinc-600 text-xs flex-shrink-0 transition-transform duration-100 group-open/session:rotate-90"
          aria-hidden="true"
        >
          ›
        </span>

        {/* Project name (primary) + session ID + path (secondary) */}
        <div className="flex-1 min-w-0">
          {(() => {
            // Prefer joined projects.name (customer-friendly) over the
            // path-or-id-based fallback. Projects synthesized by the engine
            // (e.g. proj_obs_*) have a real name in the projects table even
            // though projectId looks opaque.
            const projectName = session.projectName ?? projectNameFromId(session.projectId);
            return (
              <>
                <div className="flex items-center gap-2">
                  <Link
                    href={`/sessions/${encodeURIComponent(session.sessionId)}`}
                    className="text-sm font-semibold text-zinc-100 truncate hover:text-indigo-300 hover:underline transition-colors"
                    data-testid="open-session-from-hub"
                  >
                    {projectName ?? `#${session.sessionId.slice(0, 8)}`}
                  </Link>
                  {isLive && (
                    <span className="inline-flex items-center gap-1 flex-shrink-0">
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 pulse-dot" />
                      <span className="text-[10px] text-emerald-400">Live</span>
                    </span>
                  )}
                  {/* The chip only appears when both (a) the session was
                      written by the bridge AND (b) we resolved a run id.
                      The query-side already filters at this same gate, so
                      with ARTH_ORCHESTRATE_ENABLED off the chip never
                      renders even if a synthesized row leaked into the data. */}
                  {session.isOrchestrate && session.runId && (
                    <StopPropagationLink
                      href={`/runs/${encodeURIComponent(session.runId)}`}
                      className="ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20 hover:text-emerald-200 text-[10px] font-medium transition-colors"
                      data-testid="hub-orchestrate-chip"
                      title="Orchestrate-driven run — open run controls"
                    >
                      ↻ orchestrate · {session.runId.slice(-8)}
                    </StopPropagationLink>
                  )}
                  <Link
                    href={`/sessions/${encodeURIComponent(session.sessionId)}`}
                    className={`${session.isOrchestrate && session.runId ? "" : "ml-auto"} inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/20 hover:text-indigo-200 text-[10px] font-medium transition-colors`}
                  >
                    ↗ Open
                  </Link>
                </div>
                <p className="text-[10px] text-zinc-500 mt-0.5 truncate">
                  {projectName ? (
                    <>
                      <span className="num text-zinc-500">
                        #{session.sessionId.slice(0, 8)}
                      </span>
                      {session.projectId && (
                        <span className="text-zinc-600"> · {session.projectId}</span>
                      )}
                    </>
                  ) : (
                    session.projectId
                  )}
                </p>
              </>
            );
          })()}
        </div>

        {/* Segment count */}
        <span className="num text-[10px] text-zinc-500 w-24 text-right flex-shrink-0">
          {session.totalSegments} segment{session.totalSegments !== 1 ? "s" : ""}
        </span>

        {/* Span count */}
        <span className="num text-[10px] text-zinc-500 w-16 text-right flex-shrink-0 hidden sm:block">
          {session.totalSpans} span{session.totalSpans !== 1 ? "s" : ""}
        </span>

        {/* Duration */}
        <span className="num text-[10px] text-zinc-400 w-20 text-right flex-shrink-0 hidden sm:block">
          {formatDuration(session.totalDurationMs)}
        </span>

        {/* Cost */}
        <span className="num text-[10px] text-amber-400/80 w-16 text-right flex-shrink-0 hidden sm:block">
          {formatCost(session.totalCostUsd)}
        </span>

        {/* Latest activity */}
        <Timestamp
          date={session.endedAt ?? session.startedAt}
          className="num text-[10px] text-zinc-500 w-28 text-right flex-shrink-0 hidden md:block"
        />
      </summary>

      {/* Expanded segment list */}
      <div
        role="list"
        aria-label={`Segments for session ${session.sessionId.slice(0, 8)}`}
        className="bg-zinc-950/30"
      >
        {session.segments.map((seg, i) => {
          const prev = i > 0 ? session.segments[i - 1] : null;
          const gapMs = prev ? computeGapMs(prev.endedAt, seg.startedAt) : null;
          return (
            <Fragment key={`${session.sessionId}-seg-${seg.segmentIdx}`}>
              {gapMs !== null && <IdleGapDivider gapMs={gapMs} />}
              <SegmentRow segment={seg} totalSegments={session.totalSegments} sessionLive={isLive} />
            </Fragment>
          );
        })}
      </div>
    </details>
  );
}
