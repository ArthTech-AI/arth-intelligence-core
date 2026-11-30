export const dynamic = "force-dynamic";
export const revalidate = 0;

import { notFound } from "next/navigation";
import { Suspense } from "react";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import Link from "next/link";
import { parseTraceIdsCsv } from "@/lib/trace-ids";
import {
  getSegmentDetail,
  getSessionSegments,
  formatSegmentDuration,
  formatSegmentCost,
  formatBoundaryReason,
} from "@/lib/queries-sessions";
import { isSegmentLive } from "@/lib/sessions-shared";
import { getTraceCost } from "@/lib/queries-traces";
import { SessionNarrative } from "@/components/waterfall/narrative/session-narrative";
import { StraddlingTraceBanner } from "@/components/sessions/straddling-trace-banner";
import { Timestamp } from "@/components/shared/timestamp";
import type { ReactNode } from "react";
import { LegacyCost } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ sessionId: string; idx: string }>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function shortId(id: string): string {
  return id.slice(0, 8);
}

// ─── Stat tile ────────────────────────────────────────────────────────────────

interface StatTileProps {
  label: string;
  value: ReactNode;
  accent?: string;
}

function StatTile({ label, value, accent }: StatTileProps) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-4">
      <p className="text-[10px] text-zinc-500 uppercase tracking-wider mb-1">{label}</p>
      <p className={`num text-xl font-semibold tracking-tight ${accent ?? "text-zinc-100"}`}>
        {value}
      </p>
    </div>
  );
}

// ─── Breadcrumb ───────────────────────────────────────────────────────────────

interface BreadcrumbProps {
  segments: { label: string; href?: string }[];
}

function Breadcrumb({ segments }: BreadcrumbProps) {
  return (
    <nav aria-label="Breadcrumb" className="flex items-center gap-1.5">
      {segments.map((seg, i) => (
        <span key={i} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-zinc-700 text-xs">/</span>}
          {seg.href ? (
            <Link
              href={seg.href}
              className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
            >
              {seg.label}
            </Link>
          ) : (
            <span className="text-xs text-zinc-400">{seg.label}</span>
          )}
        </span>
      ))}
    </nav>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function SegmentDetailPage({ params }: PageProps) {
  const { sessionId, idx } = await params;
  const segmentIdx = parseInt(idx, 10);

  if (isNaN(segmentIdx)) notFound();

  const [detail, sessionDetail] = await Promise.all([
    getSegmentDetail(sessionId, segmentIdx),
    getSessionSegments(sessionId),
  ]);

  if (!detail) notFound();

  const { segment, spans } = detail;

  // Fetch cost per trace and sum. A segment may span multiple trace IDs
  // (traceIdsCsv). We call getTraceCost() for each and sum the non-null
  // costUsd values. If all are null (no metrics correlated), we pass null
  // so the MetricsRow shows "—" rather than "$0.00".
  const segmentTraceIds: string[] = parseTraceIdsCsv(segment.traceIdsCsv);
  const traceCosts = segmentTraceIds.length > 0
    ? await Promise.all(segmentTraceIds.map((tid) => getTraceCost(tid)))
    : [];
  const hasCostData = traceCosts.some((c) => c.costUsd !== null);
  const segmentCostUsd = hasCostData
    ? traceCosts.reduce<number>((sum, c) => sum + (c.costUsd ?? 0), 0)
    : null;
  const totalSegments = sessionDetail?.segments.length ?? 1;

  // Detect straddling traces: spans whose endNs > segment end (if segment is closed)
  const straddlingTraceIds: string[] = [];
  if (segment.endedAt && segment.traceIdsCsv) {
    const segEndNs = BigInt(segment.endedAt.getTime()) * BigInt(1_000_000);
    const seenTraces = new Set<string>();
    for (const span of spans) {
      if (span.endNs && span.endNs > segEndNs && !seenTraces.has(span.traceId)) {
        straddlingTraceIds.push(span.traceId);
        seenTraces.add(span.traceId);
      }
    }
  }

  const traceDurationMs = segment.durationMs ?? 0;
  // MIN startNs over non-null spans. Array.find() would silently fall back
  // to BigInt(0) if a null-startNs span sorted first, which would render
  // every waterfall bar at 100% width relative to epoch 0.
  const traceStartNs = spans.reduce<bigint | null>(
    (min, s) =>
      s.startNs != null && (min === null || s.startNs < min) ? s.startNs : min,
    null,
  ) ?? BigInt(0);

  const shortSessionId = shortId(sessionId);
  const breadcrumbs = [
    { label: orchestrateUiEnabled() ? "Observability" : "Hub", href: "/" },
    { label: "Sessions", href: "/sessions" },
    { label: `#${shortSessionId}`, href: `/sessions/${encodeURIComponent(sessionId)}` },
    { label: `Segment ${segmentIdx}` },
  ];

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Breadcrumb */}
      <div className="space-y-2">
        <Breadcrumb segments={breadcrumbs} />

        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold text-zinc-100">
            Segment{" "}
            <span className="num font-mono text-indigo-400">{segmentIdx}</span>
          </h1>
          {isSegmentLive(segment) && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-emerald-500/10 border border-emerald-500/20">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 pulse-dot" />
              <span className="text-[10px] text-emerald-400 uppercase tracking-wider">Live</span>
            </span>
          )}
        </div>

        {/* Metadata row */}
        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-500">
          <span>
            Boundary{" "}
            <span className="text-zinc-300">{formatBoundaryReason(segment.boundaryReason)}</span>
          </span>
          <span>
            Start <Timestamp date={segment.startedAt} className="num font-mono text-zinc-400" />
          </span>
          {segment.dominantSkill && (
            <span>
              Skill{" "}
              <span className="text-indigo-400 bg-indigo-500/10 border border-indigo-500/20 rounded-sm px-1.5 py-0.5">
                {segment.dominantSkill}
              </span>
            </span>
          )}
          {segment.manualOverride === 1 && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] bg-indigo-500/10 border-indigo-500/20 text-indigo-400">
              manual
            </span>
          )}
        </div>
      </div>

      {/* Straddling trace banner */}
      {straddlingTraceIds.length > 0 && (
        <StraddlingTraceBanner
          sessionId={sessionId}
          segmentIdx={segmentIdx}
          totalSegments={totalSegments}
          straddlingTraceIds={straddlingTraceIds}
        />
      )}

      {/* Stat tiles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatTile
          label="Duration"
          value={formatSegmentDuration(segment.durationMs)}
          accent="text-indigo-400"
        />
        <StatTile
          label="Spans"
          value={String(segment.spanCount)}
          accent="text-sky-400"
        />
        <StatTile
          label="Cost"
          value={<LegacyCost variant="full">{formatSegmentCost(segment.costUsd)}</LegacyCost>}
          accent="text-amber-400"
        />
        <StatTile
          label="Segmentation"
          value={segment.segmentationSource}
        />
      </div>

      {/* Waterfall section — reuse existing SpanWaterfall */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <h2 className="text-xs font-medium text-zinc-300 uppercase tracking-wider">
            Span waterfall
          </h2>
          <span className="num text-[10px] text-zinc-600">
            {spans.length} span{spans.length !== 1 ? "s" : ""}
          </span>
        </div>

        <div className="p-4">
          <Suspense fallback={<div className="h-24 flex items-center justify-center text-xs text-zinc-500">Loading spans…</div>}>
            <SessionNarrative
              spans={spans}
              traceDurationMs={traceDurationMs}
              traceStartNs={traceStartNs}
              costUsd={segmentCostUsd}
            />
          </Suspense>
        </div>
      </div>

      {/* Navigation between segments */}
      <div className="flex items-center justify-between text-xs">
        {segmentIdx > 0 ? (
          <Link
            href={`/sessions/${encodeURIComponent(sessionId)}/segments/${segmentIdx - 1}`}
            className="flex items-center gap-1 text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            ← Segment {segmentIdx - 1}
          </Link>
        ) : (
          <span />
        )}
        {segmentIdx < totalSegments - 1 ? (
          <Link
            href={`/sessions/${encodeURIComponent(sessionId)}/segments/${segmentIdx + 1}`}
            className="flex items-center gap-1 text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Segment {segmentIdx + 1} →
          </Link>
        ) : (
          <span />
        )}
      </div>
    </div>
  );
}
