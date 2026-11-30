export const dynamic = "force-dynamic";
export const revalidate = 0;

import { Suspense } from "react";
import { notFound } from "next/navigation";
import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getSessionSegments } from "@/lib/queries-sessions";
import { projectBasename } from "@/lib/session-summary";
import { isSegmentLive } from "@/lib/sessions-shared";
import { getDb } from "@/lib/db";
import { sessions } from "@arth/engine";
import { sql as drizzleSql } from "drizzle-orm";
import { SessionLiveRefresh } from "@/components/sessions/session-live-refresh";
import { Timestamp } from "@/components/shared/timestamp";
import { SessionDagPanel } from "@/components/sessions/session-dag-panel";
import { TurnTimelineSection } from "@/components/run-explorer/turn-timeline-section";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ sessionId: string }>;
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
              className="text-xs text-zinc-400 hover:text-zinc-300 transition-colors"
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

// ─── DAG panel skeleton ────────────────────────────────────────────────────────
// #253: shown while SessionDagPanel awaits getSessionAgentDag() (the full
// per-session span scan) so the identity header above (title, timestamp,
// breadcrumb) can paint immediately instead of blocking on that scan.

function SessionDagPanelSkeleton() {
  return (
    <div className="space-y-3 animate-pulse" aria-busy="true" aria-label="Loading session detail">
      <div className="h-4 w-24 rounded bg-zinc-800/60" />
      <div className="h-3 w-2/3 rounded bg-zinc-800/40" />
      <div className="h-3 w-1/3 rounded bg-zinc-800/40" />
      <div className="h-40 rounded bg-zinc-900 border border-zinc-800" />
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function SessionDetailPage({ params }: PageProps) {
  const { sessionId } = await params;

  // HIGH #8: query runId from sessions table for deep-link badge wiring
  async function getSessionRunId(sid: string): Promise<string | null> {
    try {
      const db = getDb();
      const { eq } = await import("drizzle-orm");
      const [row] = await db.select({ runId: sessions.runId }).from(sessions).where(eq(sessions.id, sid));
      return row?.runId ?? null;
    } catch {
      return null;
    }
  }

  // #253: cheap header path — segment aggregates + runId only. Deliberately
  // does NOT await getSessionAgentDag() here; that full-span-scan is deferred
  // to <SessionDagPanel> inside the Suspense boundary below so this part of
  // the page can stream in immediately regardless of session size.
  const [initialDetail, runId] = await Promise.all([
    getSessionSegments(sessionId),
    getSessionRunId(sessionId),
  ]);
  let detail = initialDetail;

  // Metric-only fallback: if no session_segments row exists but the session
  // has rows in `metrics` (e.g. a no-toolkit baseline that emitted only CC
  // native OTEL), synthesize a stub detail so the page renders cost / project
  // info from metric attributes instead of 404'ing. Pairs with the Hub
  // surfacing in queries-traces.ts that makes these clickable in the first place.
  if (!detail) {
    const db = getDb();
    const stubRows = await db.execute<{
      project_name: string | null;
      project_cwd: string | null;
      experiment: string | null;
      cost_usd: number | null;
      started_at: Date | string | null;
      ended_at: Date | string | null;
      metric_count: number;
    }>(drizzleSql`
      SELECT
        MAX(attributes->>'project.name')                  AS project_name,
        MAX(attributes->>'project.cwd')                   AS project_cwd,
        MAX(attributes->>'arth.experiment')               AS experiment,
        SUM(CASE WHEN metric_name = 'claude_code.cost.usage'
                 THEN value_double END)                    AS cost_usd,
        MIN(ingested_at)                                  AS started_at,
        MAX(ingested_at)                                  AS ended_at,
        COUNT(*)::int                                     AS metric_count
      FROM metrics
      WHERE session_id_attr = ${sessionId}
      HAVING COUNT(*) > 0
    `);
    const stub = Array.from(stubRows)[0];
    if (!stub) notFound();
    const startedDate = stub.started_at instanceof Date
      ? stub.started_at
      : new Date(String(stub.started_at ?? new Date().toISOString()));
    const endedDate = stub.ended_at instanceof Date
      ? stub.ended_at
      : new Date(String(stub.ended_at ?? startedDate.toISOString()));
    const durationMs = Math.max(0, endedDate.getTime() - startedDate.getTime());
    const nowIso = new Date();
    detail = {
      sessionId,
      projectId: stub.project_name ?? stub.project_cwd ?? null,
      segments: [{
        id: `metric-only-${sessionId}`,
        sessionId,
        projectId: stub.project_name ?? stub.project_cwd ?? null,
        segmentIdx: 0,
        startedAt: startedDate,
        endedAt: endedDate,
        lastActivityAt: endedDate,
        boundaryReason: "session_start",
        spanCount: 0,
        traceIdsCsv: null,
        costUsd: stub.cost_usd ?? 0,
        durationMs,
        dominantSkill: null,
        manualOverride: 0,
        segmentationSource: "backfill",
        createdAt: nowIso,
        updatedAt: nowIso,
      }],
    };
  }

  const shortId = sessionId.slice(0, 8);
  const projectName = projectBasename(detail.projectId);
  const breadcrumbs = [
    { label: orchestrateUiEnabled() ? "Observability" : "Hub", href: "/" },
    { label: "Sessions", href: "/sessions" },
    { label: projectName ? `${projectName} · #${shortId}` : `#${shortId}` },
  ];

  const latestSegment = detail.segments[detail.segments.length - 1] ?? null;
  // Segment-based liveness — kept as the SOLE signal for SessionLiveRefresh so
  // it can mount from the cheap header without waiting on the DAG scan. Also
  // the more reliable of the two historically (dag.status flips to
  // "completed" mid-run between bursts; see SessionDagPanel/AgentDagCanvas).
  const live = latestSegment ? isSegmentLive(latestSegment) : false;
  const firstSegment = detail.segments[0] ?? null;
  const startedAt = firstSegment?.startedAt ?? null;

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Breadcrumb */}
      <Breadcrumb segments={breadcrumbs} />

      {/* Header — L1 identity: project basename + start-time. Renders from
          segment aggregates only — no span scan required (#253). */}
      <div className="space-y-2">
        <div className="flex items-baseline gap-3 flex-wrap">
          <h1
            className="text-xl font-semibold text-zinc-100 truncate max-w-xl"
            title={`${detail.projectId ?? ""}\n#${sessionId}`}
          >
            {projectName ?? "Session"}
          </h1>
          {startedAt && (
            <Timestamp
              date={startedAt}
              className="text-[11px] text-zinc-500 tabular-nums"
            />
          )}
        </div>

        {/* B4 — keep the view live while the session is active. */}
        <SessionLiveRefresh sessionId={sessionId} active={live} />

        {/* Run Explorer: per-turn timeline (cost, routing reason, latency). Its list-price
            total is the headline figure; the legacy tier-rate $ figures below are
            secondary and labelled as such.
            Own Suspense boundary so a slow transcript read never blocks the DAG
            panel. Live turns arrive via SessionLiveRefresh's router.refresh(). */}
        <section aria-labelledby="run-explorer-heading" className="space-y-3">
          <h2 id="run-explorer-heading" className="text-sm font-semibold text-zinc-200">
            Turns
          </h2>
          <Suspense fallback={<SessionDagPanelSkeleton />}>
            <TurnTimelineSection sessionId={sessionId} />
          </Suspense>
        </section>

        {/* Everything below (status, summary sentence, skill chips, cost/duration
            stats, insights, DAG/Story/Spans/Trace tabs) depends on the full-span
            DAG scan — streamed in behind Suspense so it never blocks the header
            above. */}
        <Suspense fallback={<SessionDagPanelSkeleton />}>
          <SessionDagPanel
            sessionId={sessionId}
            segments={detail.segments}
            live={live}
            runId={runId}
          />
        </Suspense>
      </div>
    </div>
  );
}
