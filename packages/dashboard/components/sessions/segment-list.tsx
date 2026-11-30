"use client";

import { Fragment } from "react";
import Link from "next/link";
import type { SessionSegmentRow } from "@/lib/sessions-shared";
import { computeIdleGapMs } from "@/lib/sessions-shared";
import { SegmentCard } from "./segment-card";
import { IdleGapDivider } from "./idle-gap-divider";
import { MergeSplitMenu } from "./merge-split-menu";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SegmentListProps {
  sessionId: string;
  segments: SessionSegmentRow[];
  /** Called when a mutation succeeds so parent can refresh data */
  onMutationSuccess?: () => void;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SegmentList({ sessionId, segments, onMutationSuccess }: SegmentListProps) {
  const sorted = [...segments].sort((a, b) => a.segmentIdx - b.segmentIdx);

  return (
    <div role="list" aria-label={`Segments for session ${sessionId}`}>
      {sorted.map((segment, i) => {
        // M3.1 (#53): render an <IdleGapDivider> between every consecutive
        // pair where the gap (next.startedAt - prev.endedAt) is positive.
        // Skip the divider before index 0 — there's no previous segment.
        const prev = i > 0 ? sorted[i - 1] : null;
        const gapMs = prev ? computeIdleGapMs(prev, segment) : null;
        return (
          <Fragment key={segment.id}>
            {gapMs !== null && <IdleGapDivider gapMs={gapMs} />}
            <div className="relative group/row">
              <Link
                href={`/sessions/${encodeURIComponent(sessionId)}/segments/${segment.segmentIdx}`}
                className="block focus:outline-none"
                aria-label={`Open segment ${segment.segmentIdx} waterfall`}
              >
                <SegmentCard segment={segment} />
              </Link>

              {/* 3-dot menu on hover */}
              <div className="absolute right-8 top-1/2 -translate-y-1/2 opacity-0 group-hover/row:opacity-100 transition-opacity duration-100">
                <MergeSplitMenu
                  sessionId={sessionId}
                  segment={segment}
                  allSegments={sorted}
                  onMutationSuccess={onMutationSuccess}
                />
              </div>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
