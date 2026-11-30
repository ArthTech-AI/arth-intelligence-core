import Link from "next/link";

// ─── StraddlingTraceBanner ────────────────────────────────────────────────────

export interface StraddlingTraceBannerProps {
  sessionId: string;
  /** Current segment index */
  segmentIdx: number;
  /** Total number of segments — if segmentIdx is the last, no "next segment" link */
  totalSegments: number;
  /** Trace IDs that straddle the next boundary */
  straddlingTraceIds: string[];
}

export function StraddlingTraceBanner({
  sessionId,
  segmentIdx,
  totalSegments,
  straddlingTraceIds,
}: StraddlingTraceBannerProps) {
  if (straddlingTraceIds.length === 0) return null;
  const hasNext = segmentIdx < totalSegments - 1;

  return (
    <div
      className="flex items-center gap-2 px-4 py-2 bg-amber-500/5 border border-amber-500/20 rounded-sm text-xs text-amber-400"
      role="note"
      aria-label="Straddling traces notice"
      data-testid="straddling-trace-banner"
    >
      <span className="text-amber-500/60">⚠</span>
      <span>
        {straddlingTraceIds.length === 1 ? (
          <>
            Trace{" "}
            <Link
              href={`/traces/${straddlingTraceIds[0]}`}
              className="font-mono underline underline-offset-2 hover:text-amber-300 transition-colors"
            >
              {straddlingTraceIds[0].slice(0, 8)}…
            </Link>{" "}
            continues across this segment boundary
          </>
        ) : (
          <>
            {straddlingTraceIds.length} traces continue across this segment boundary
          </>
        )}
        {hasNext && (
          <>
            {" — "}
            <Link
              href={`/sessions/${encodeURIComponent(sessionId)}/segments/${segmentIdx + 1}`}
              className="underline underline-offset-2 hover:text-amber-300 transition-colors"
            >
              next segment →
            </Link>
          </>
        )}
      </span>
    </div>
  );
}
