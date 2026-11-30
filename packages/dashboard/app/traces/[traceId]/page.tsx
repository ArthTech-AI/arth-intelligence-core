export const dynamic = "force-dynamic";
export const revalidate = 0;

import { notFound } from "next/navigation";
import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { Suspense } from "react";
import { getTraceWithSpans, formatDuration, formatCost, getTraceCost, getTraceSegmentContext } from "@/lib/queries-traces";
import { SessionNarrative } from "@/components/waterfall/narrative/session-narrative";
import { OutcomeBadge } from "@/components/waterfall/outcome-badge";
import { ErrorsInFlowPill } from "@/components/waterfall/errors-in-flow-pill";
import { CostSourceBadge } from "@/components/waterfall/cost-source-badge";
import type { Outcome } from "@/lib/traces-schema";
import { SpanDensitySparkline } from "@/components/waterfall/span-density-sparkline";
import { LiveRefresh } from "@/components/waterfall/live-refresh";
import TraceDetailLoading from "./loading";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ traceId: string }>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function shortId(id: string): string {
  return id.slice(0, 8);
}

// ─── Stat tile ────────────────────────────────────────────────────────────────

interface StatTileProps {
  label: string;
  value: string;
  sub?: React.ReactNode;
  accent?: string;
}

function StatTile({ label, value, sub, accent }: StatTileProps) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-4">
      <p className="text-[10px] text-zinc-500 uppercase tracking-wider mb-1">{label}</p>
      <p className={`num text-xl font-semibold tracking-tight ${accent ?? "text-zinc-100"}`}>
        {value}
      </p>
      {sub && <div className="mt-1">{sub}</div>}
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

// ─── Segment position breadcrumb ──────────────────────────────────────────────

const BOUNDARY_COLOR_MAP: Record<string, string> = {
  session_start: "bg-sky-500/10 border-sky-500/20 text-sky-400",
  idle_gap: "bg-zinc-500/10 border-zinc-500/20 text-zinc-400",
  pr_complete: "bg-emerald-500/10 border-emerald-500/20 text-emerald-400",
  context_restart: "bg-amber-500/10 border-amber-500/20 text-amber-400",
  session_end: "bg-violet-500/10 border-violet-500/20 text-violet-400",
  manual: "bg-indigo-500/10 border-indigo-500/20 text-indigo-400",
};

const BOUNDARY_LABEL_MAP: Record<string, string> = {
  session_start: "Session start",
  idle_gap: "Idle gap",
  pr_complete: "PR complete",
  context_restart: "Context restart",
  session_end: "Session end",
  manual: "Manual",
};

interface SegmentPositionBreadcrumbProps {
  sessionId: string;
  segmentIdx: number;
  totalSegments: number;
  boundaryReason: string;
  prevTraceId: string | null;
  nextTraceId: string | null;
}

function SegmentPositionBreadcrumb({
  sessionId,
  segmentIdx,
  totalSegments,
  boundaryReason,
  prevTraceId,
  nextTraceId,
}: SegmentPositionBreadcrumbProps) {
  // Only render for multi-segment sessions (no regression for short sessions)
  if (totalSegments <= 1) return null;

  const boundaryColor =
    BOUNDARY_COLOR_MAP[boundaryReason] ?? "bg-zinc-500/10 border-zinc-500/20 text-zinc-400";
  const boundaryLabel =
    BOUNDARY_LABEL_MAP[boundaryReason] ?? boundaryReason;

  return (
    <div
      className="flex items-center gap-2 flex-wrap text-[11px] text-zinc-500"
      data-testid="segment-position-breadcrumb"
      aria-label={`Segment ${segmentIdx} of ${totalSegments} in session ${sessionId.slice(0, 8)}`}
    >
      {/* Session link */}
      <span className="font-mono text-zinc-600">
        Session{" "}
        <Link
          href={`/sessions/${encodeURIComponent(sessionId)}`}
          className="text-zinc-400 hover:text-zinc-200 transition-colors"
        >
          {sessionId.slice(0, 8)}
        </Link>
      </span>

      <span className="text-zinc-700">·</span>

      {/* Segment position */}
      <span>
        Segment{" "}
        <span className="num text-zinc-300">
          {segmentIdx}
        </span>{" "}
        of{" "}
        <span className="num text-zinc-300">{totalSegments}</span>
      </span>

      <span className="text-zinc-700">·</span>

      {/* Boundary reason badge (reuses SegmentCard colour map) */}
      <span
        className={`inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] ${boundaryColor}`}
        title={`This segment started due to: ${boundaryLabel}`}
      >
        {boundaryLabel}
      </span>

      <span className="text-zinc-700">·</span>

      {/* Prev / Next navigation */}
      <span className="flex items-center gap-1.5">
        {prevTraceId ? (
          <Link
            href={`/traces/${prevTraceId}`}
            className="text-zinc-500 hover:text-zinc-200 transition-colors"
            aria-label="Previous segment trace"
          >
            ← prev
          </Link>
        ) : (
          <span className="text-zinc-700 cursor-default">← prev</span>
        )}
        <span className="text-zinc-700">|</span>
        {nextTraceId ? (
          <Link
            href={`/traces/${nextTraceId}`}
            className="text-zinc-500 hover:text-zinc-200 transition-colors"
            aria-label="Next segment trace"
          >
            next →
          </Link>
        ) : (
          <span className="text-zinc-700 cursor-default">next →</span>
        )}
      </span>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function TraceDetailPage({ params }: PageProps) {
  const { traceId } = await params;
  const [detail, traceCost, segmentCtx] = await Promise.all([
    getTraceWithSpans(traceId),
    getTraceCost(traceId),
    getTraceSegmentContext(traceId),
  ]);

  if (!detail) notFound();

  const { trace, spanList, lifecycleState } = detail;
  const shortTraceId = shortId(traceId);

  // Compute traceStartNs as the MIN over non-null startNs values.
  // Array.find() would silently fall back to BigInt(0) if a null-startNs
  // span sorted first, which would render every waterfall bar at 100% width
  // relative to epoch 0.
  const traceDurationMs = trace.durationMs ?? 0;
  const traceStartNs = spanList.reduce<bigint | null>(
    (min, s) =>
      s.startNs != null && (min === null || s.startNs < min) ? s.startNs : min,
    null,
  ) ?? BigInt(0);

  const attrs = trace.attributes as Record<string, unknown> | null;
  const projectName = attrs?.["project.name"] as string | undefined
    ?? attrs?.["project.cwd"] as string | undefined
    ?? "Unknown project";
  const sessionId = trace.sessionId ?? "—";
  const tool = trace.tool ?? "—";

  // Sub-stats for span count tile
  const agentCount = trace.agentCount ?? 0;
  const toolSpanCount = spanList.filter((s) => s.name.startsWith("tool")).length;

  // Breadcrumb: Hub → Traces → <project basename> → #traceId
  // Customers care more about which codebase they're inspecting
  // ("acme-app", "billing-api") than the cryptic session id.
  // Derive the basename from trace.projectId (filesystem path) — this is
  // separate from the `projectName` variable above which is sourced from
  // span attributes and used in the stat tile.
  const projectBasename = (() => {
    if (!trace.projectId) return null;
    const trimmed = trace.projectId.replace(/\/+$/, "");
    const idx = trimmed.lastIndexOf("/");
    const name = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
    return name || null;
  })();

  const breadcrumbs = [
    { label: orchestrateUiEnabled() ? "Observability" : "Hub", href: "/" },
    { label: "Traces", href: "/traces" },
    ...(projectBasename
      ? [{ label: projectBasename, href: "/traces" }]
      : []),
    { label: `#${shortTraceId}` },
  ];

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Live refresh — polls every 3s while the session is still in-flight */}
      <LiveRefresh
        interval={3000}
        traceEndedAt={trace.endedAt ?? null}
        showIndicator={true}
      />

      {/* Breadcrumb */}
      <div className="space-y-2">
        <Breadcrumb segments={breadcrumbs} />

        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-lg font-semibold text-zinc-100">
            Session{" "}
            <span className="num font-mono text-indigo-400">#{shortTraceId}</span>
          </h1>
          {!trace.endedAt && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-emerald-500/10 border border-emerald-500/20">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 pulse-dot" />
              <span className="text-[10px] text-emerald-400 uppercase tracking-wider">Live</span>
            </span>
          )}
          {trace.sessionId && (
            <Link
              href={`/sessions/${encodeURIComponent(trace.sessionId)}`}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/20 hover:border-indigo-500/50 hover:text-indigo-200 text-xs font-medium transition-colors"
              data-testid="open-session-view"
            >
              ↗ Open Story / DAG view
            </Link>
          )}
        </div>

        {/* Project + tool metadata row */}
        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-500">
          <span>
            Project <span className="text-zinc-300 font-medium">{projectName}</span>
          </span>
          <span>
            Session <span className="num font-mono text-zinc-400">{shortId(sessionId)}</span>
          </span>
          <span>
            Tool <span className="text-zinc-300">{tool}</span>
          </span>
        </div>
      </div>

      {/* Stat tiles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatTile
          label="Duration"
          value={formatDuration(traceDurationMs)}
          accent="text-indigo-400"
          sub={
            spanList.length > 0 ? (
              <SpanDensitySparkline
                spans={spanList}
                traceStartNs={traceStartNs}
                traceDurationMs={traceDurationMs}
                width={80}
                height={16}
              />
            ) : null
          }
        />
        <StatTile
          label="Spans"
          value={String(trace.spanCount ?? spanList.length)}
          accent="text-sky-400"
          sub={
            <p className="text-[10px] text-zinc-600">
              {agentCount > 0 && `${agentCount} agent${agentCount !== 1 ? "s" : ""} · `}
              {toolSpanCount} tool call{toolSpanCount !== 1 ? "s" : ""}
            </p>
          }
        />
        <StatTile
          label="Cost"
          value={formatCost(trace.costUsd)}
          accent="text-amber-400"
          sub={
            <div className="flex items-center gap-1.5 flex-wrap">
              <CostSourceBadge costSource={trace.costSource} />
              {trace.costSource === "expected_but_missing" ? (
                <span className="text-[10px] text-zinc-600">
                  Enable <code className="text-indigo-400">CLAUDE_CODE_ENABLE_TELEMETRY</code>
                </span>
              ) : null}
            </div>
          }
        />
        <StatTile
          label="Outcome"
          value=""
          sub={
            <div className="flex items-center gap-1.5 flex-wrap">
              <OutcomeBadge
                outcome={trace.outcome as Outcome}
                lifecycleState={lifecycleState}
              />
              <ErrorsInFlowPill errorCount={trace.errorCount ?? 0} />
            </div>
          }
        />
      </div>

      {/* Segment position breadcrumb — only renders for multi-segment sessions */}
      {segmentCtx && segmentCtx.totalSegments > 1 && (
        <SegmentPositionBreadcrumb
          sessionId={segmentCtx.sessionId}
          segmentIdx={segmentCtx.segmentIdx}
          totalSegments={segmentCtx.totalSegments}
          boundaryReason={segmentCtx.boundaryReason}
          prevTraceId={segmentCtx.prevTraceId}
          nextTraceId={segmentCtx.nextTraceId}
        />
      )}

      {/* Waterfall section */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <h2 className="text-xs font-medium text-zinc-300 uppercase tracking-wider">
            Trace waterfall
          </h2>
          <span className="num text-[10px] text-zinc-600">
            {spanList.length} span{spanList.length !== 1 ? "s" : ""}
          </span>
        </div>

        <div className="p-4">
          <Suspense fallback={<TraceDetailLoading />}>
            <SessionNarrative
              spans={spanList}
              traceDurationMs={traceDurationMs}
              traceStartNs={traceStartNs}
              costUsd={traceCost.costUsd}
              dbOutcome={trace.outcome as Outcome}
              lifecycleState={lifecycleState}
            />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
