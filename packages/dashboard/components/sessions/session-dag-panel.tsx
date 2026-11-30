// ─── SessionDagPanel (#253) ────────────────────────────────────────────────
// Everything on the session detail page that depends on getSessionAgentDag()
// — the full-span-scan semantic engine that builds the DAG/Story views. That
// scan is the actual cost behind the "1,900+ span session takes ~5s cold"
// symptom in issue #253.
//
// This is a separate async Server Component so app/sessions/[sessionId]/page.tsx
// can wrap it in <Suspense>: the cheap header (breadcrumb, project name,
// timestamp) streams in immediately from session_segments aggregates, while
// this panel (status pill, summary sentence, skill chips, cost/duration
// stats, insights, DAG/Story/Spans/Trace tabs) streams in behind it once the
// DAG scan finishes. The DAG computation itself is unchanged — this only
// decouples WHEN it blocks rendering, not how expensive it is.

import Link from "next/link";
import { getSessionAgentDag } from "@/lib/queries-agent-dag";
import type { SessionAgentDag } from "@/lib/queries-agent-dag";
import { getRunQandA } from "@/lib/queries-runs";
import { getSessionMarkers } from "@/lib/queries-sessions";
import type { SessionSegmentRow } from "@/lib/sessions-shared";
import { composeSessionSummary } from "@/lib/session-summary";
import { InsightsStrip } from "@/components/sessions/insights-strip";
import { getDb } from "@/lib/db";
import { sql as drizzleSql } from "drizzle-orm";
import { metrics } from "@/lib/traces-schema";
import { CostBreakdown, type CostBreakdownData } from "@/components/sessions/cost-breakdown";
import { OwnerCostCrosstab } from "@/components/sessions/owner-cost-crosstab";
import {
  getSessionOwnerCostRollup,
  computeReconciliation,
  getSessionSkillCost,
  deriveOwnerRollupFromDag,
  getSessionHasNativeCost,
  getSessionUnpricedModels,
} from "@/lib/queries-cost-rollup";
import { SkillCostBreakdown } from "@/components/sessions/skill-cost-breakdown";
import { ExplainSessionButton } from "@/components/sessions/explain-session-button";
import { REGISTRY_SYNCED_AT } from "@arth/shared";
import { DropMarkerButton } from "@/components/sessions/drop-marker-button";
import { AdminExportButton } from "@/components/experiments/launch-tagged-session-modal";
import type { MarkerAnnotation } from "@/components/sessions/agent-dag-canvas";
import { StatusBadge } from "@/components/shared/status-badge";
import { SessionViewToggle } from "@/components/sessions/session-view-toggle";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";
import { CostSourceBadge } from "@/components/waterfall/cost-source-badge";

// ─── Status pill ──────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<"active" | "completed" | "errored", string> = {
  active: "Active",
  completed: "Completed",
  errored: "Errored",
};

function StatusPill({ status }: { status: "active" | "completed" | "errored" }) {
  return <StatusBadge status={status} label={STATUS_LABEL[status]} />;
}

// ─── Duration formatter ───────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function formatCost(costUsd: number): string {
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.01) return "<$0.01";
  return `$${costUsd.toFixed(2)}`;
}

// Phase-tinted pills for the L3 skill row — one accent per phase, zinc fallback for "other".
const PHASE_PILL: Record<string, string> = {
  plan:   "text-violet-300 bg-violet-500/10 border-violet-500/30",
  build:  "text-emerald-300 bg-emerald-500/10 border-emerald-500/30",
  test:   "text-amber-300 bg-amber-500/10 border-amber-500/30",
  review: "text-sky-300 bg-sky-500/10 border-sky-500/30",
  other:  "text-zinc-300 bg-zinc-800/60 border-zinc-700",
};

// ─── Cost breakdown query (SC-6 / SC-9) ──────────────────────────────────────
// Only runs for claude-code sessions. Returns null for all other service types.

async function getSessionCostBreakdown(sessionId: string): Promise<CostBreakdownData | null> {
  try {
    const db = getDb();

    const serviceRows = await db
      .select({
        serviceName: metrics.serviceName,
      })
      .from(metrics)
      .where(
        drizzleSql`${metrics.sessionIdAttr} = ${sessionId} AND ${metrics.serviceName} IS NOT NULL`,
      )
      .limit(1);

    const serviceName = serviceRows[0]?.serviceName ?? null;
    if (serviceName !== "claude-code") return null;

    const rows = await db
      .select({
        query_source: drizzleSql<string>`COALESCE(${metrics.attributes}->>'query_source', 'unknown')`,
        model: metrics.model,
        cost_usd: drizzleSql<number | null>`SUM(COALESCE(${metrics.valueDouble}, ${metrics.valueInt}::float)) FILTER (WHERE ${metrics.metricName} = 'claude_code.cost.usage')`,
        tokens_in: drizzleSql<number | null>`SUM(COALESCE(${metrics.valueDouble}, ${metrics.valueInt}::float)) FILTER (WHERE ${metrics.metricName} LIKE '%input%' OR ${metrics.metricName} LIKE '%prompt%')`,
        tokens_out: drizzleSql<number | null>`SUM(COALESCE(${metrics.valueDouble}, ${metrics.valueInt}::float)) FILTER (WHERE ${metrics.metricName} LIKE '%output%' OR ${metrics.metricName} LIKE '%completion%')`,
        calls: drizzleSql<number | null>`COUNT(*) FILTER (WHERE ${metrics.metricName} = 'claude_code.cost.usage')`,
      })
      .from(metrics)
      .where(drizzleSql`${metrics.sessionIdAttr} = ${sessionId} AND ${metrics.serviceName} = 'claude-code'`)
      .groupBy(
        drizzleSql`COALESCE(${metrics.attributes}->>'query_source', 'unknown')`,
        metrics.model,
      )
      .limit(50);

    if (rows.length === 0) {
      return { service_name: "claude-code", rows: [] };
    }

    return {
      service_name: "claude-code",
      rows: rows.map((r) => ({
        query_source: (r.query_source as string) || "unknown",
        model: r.model,
        cost_usd: r.cost_usd ?? null,
        tokens_in: r.tokens_in ?? null,
        tokens_out: r.tokens_out ?? null,
        calls: r.calls ? Number(r.calls) : null,
      })),
    };
  } catch {
    return null;
  }
}

// ─── Panel ────────────────────────────────────────────────────────────────────

export interface SessionDagPanelProps {
  sessionId: string;
  segments: SessionSegmentRow[];
  live: boolean;
  runId: string | null;
}

export async function SessionDagPanel({ sessionId, segments, live, runId }: SessionDagPanelProps) {
  const [dag, costBreakdown, rawMarkers, ownerCostRollup, reconciliation, skillCost, hasNativeCost, unpricedModels] =
    await Promise.all([
      getSessionAgentDag(sessionId),
      getSessionCostBreakdown(sessionId),
      getSessionMarkers(sessionId).catch(() => []),
      getSessionOwnerCostRollup(sessionId).catch(() => null),
      // EC-7: reconciliation delta badge — runs in parallel, never blocks the page
      computeReconciliation({ sessionId }).catch(() => null),
      // Accurate per-skill cost from native cost metrics (metric→active-skill correlation)
      getSessionSkillCost(sessionId).catch(() => ({ rows: [], totalUsd: 0 })),
      // A6/C5: detect sessions where all turn_cost_facts are expected_but_missing
      getSessionHasNativeCost(sessionId).catch(() => false),
      // Turns whose exact model id has no published rate: labelled "unpriced model", not "telemetry off".
      getSessionUnpricedModels(sessionId).catch(() => [] as string[]),
    ]);
  // #27: the run's interactive Q&A (AskUserQuestion never lands as spans) — surfaced in the story.
  const qa = runId ? await getRunQandA(runId).catch(() => []) : [];

  // Native-first cost: derive the owner cross-tab from the DAG nodes, which already
  // apply the authoritative native-cost override (queries-agent-dag). This keeps
  // Cost Attribution consistent with the DAG + Cost-by-skill and never shows the
  // inflated turn_cost_facts estimate. reconciliation is suppressed for the derived
  // rollup — it mirrors the billed truth, so there's no separate source to delta.
  const ownerCostRollupView = dag ? deriveOwnerRollupFromDag(dag.nodes) : ownerCostRollup;
  const reconciliationView = dag ? null : reconciliation;

  // Transform DB marker rows → MarkerAnnotation shape for AgentDagCanvas
  const markers: MarkerAnnotation[] = rawMarkers.map((m) => ({
    label: m.label,
    timestamp: new Date(Number(m.timestampNs / BigInt(1_000_000))).toISOString(),
  }));

  const summary = composeSessionSummary(dag);
  const topLevelNodes = dag.nodes.filter((n: SessionAgentDag["nodes"][number]) => n.parentNodeId === null);

  return (
    <div className="space-y-2">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <StatusPill status={dag.status} />
          {runId && (
            <Link
              href={`/runs/${encodeURIComponent(runId)}`}
              className="text-[11px] text-indigo-400 hover:text-indigo-300"
              title="Back to the Orchestrator run that produced this session"
            >
              ← back to run
            </Link>
          )}
        </div>

        {/* L2 — outcome sentence (deterministic, no italic — it's fact, not tentative) */}
        <p className="text-[13px] text-zinc-400 max-w-3xl truncate" title={summary}>
          {summary}
        </p>

        {/* L3 — skill pill row, only when there are 2+ top-level nodes worth shaping.
            Deduped by slug (C8): same slash-command appearing N times shows ×N badge. */}
        {topLevelNodes.length >= 2 && (() => {
          const slugMap = new Map<string, { node: typeof topLevelNodes[number]; count: number }>();
          for (const n of topLevelNodes) {
            const key = n.slug ?? n.label;
            const existing = slugMap.get(key);
            if (existing) {
              existing.count += 1;
            } else {
              slugMap.set(key, { node: n, count: 1 });
            }
          }
          const dedupedChips = [...slugMap.values()];
          const MAX_CHIPS = 8;
          const visibleChips = dedupedChips.slice(0, MAX_CHIPS);
          const hiddenCount = dedupedChips.length - MAX_CHIPS;
          return (
            <div className="flex items-center gap-1.5 flex-wrap pt-0.5" aria-label="Skills run in this session">
              {visibleChips.map(({ node: n, count }) => {
                const phase = PHASE_PILL[n.phase] ?? PHASE_PILL.other;
                return (
                  <span
                    key={n.slug ?? n.id}
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium ${phase}`}
                    title={`${n.label}${count > 1 ? ` · repeated ×${count}` : ""}`}
                  >
                    <span className="truncate max-w-[160px]">/{n.slug}</span>
                    {count > 1 && (
                      <span className="text-[9px] opacity-80 tabular-nums">×{count}</span>
                    )}
                  </span>
                );
              })}
              {hiddenCount > 0 && (
                <span className="text-[10px] text-zinc-500 tabular-nums">+{hiddenCount} more</span>
              )}
            </div>
          );
        })()}

        {/* L4 — supporting metrics: values without redundant labels */}
        <div className="flex items-center gap-3 flex-wrap pt-1 text-xs text-zinc-300">
          <span className="tabular-nums" title="Wall-clock duration">{formatDuration(dag.totalDurationMs)}</span>
          <span className="text-zinc-700" aria-hidden="true">·</span>
          <span className="tabular-nums" title="Total cost">
            {!hasNativeCost && (dag.totalCostUsd === null || dag.totalCostUsd === 0) && unpricedModels.length === 0
              ? (
                <span
                  className="text-zinc-600 italic"
                  title="No native telemetry received — enable CLAUDE_CODE_ENABLE_TELEMETRY=1 to track cost"
                >
                  no cost data
                </span>
              )
              : dag.totalCostUsd !== null ? <LegacyCost variant="full">{formatCost(dag.totalCostUsd)}</LegacyCost> : "—"
            }
          </span>
          {unpricedModels.length > 0 && (
            <span data-testid="unpriced-models" title={`No published rate for: ${unpricedModels.join(", ")}`}>
              <CostSourceBadge costSource="unpriced" />
            </span>
          )}
          {dag.dominantModel && (
            <>
              <span className="text-zinc-700" aria-hidden="true">·</span>
              <span className="inline-block text-[10px] px-2 py-0.5 rounded border bg-zinc-800 border-zinc-700 text-zinc-300 font-medium">
                {dag.dominantModel}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Insights strip — hidden when empty */}
      <InsightsStrip insights={dag.insights} />

      {/* B7: grounded "Explain this session" (Approach B) — promoted to the header.
          Auto-generates for completed/errored sessions (server-cached → one cheap
          call), stays a manual button for active sessions (don't summarize a
          session still in flight). */}
      <ExplainSessionButton sessionId={sessionId} autoLoad={dag.status !== "active"} />

      {/* T15: Cost breakdown — SC-6 / SC-9: only for claude-code sessions */}
      {costBreakdown && (
        <CostBreakdown data={costBreakdown} />
      )}

      {/* Accurate per-skill cost — native cost metrics correlated to the active skill.
          Answers "where did the money go" even when turn_cost_facts is empty. */}
      {skillCost.rows.length > 0 && <SkillCostBreakdown data={skillCost} />}

      {/* CAP Phase 5 M5: Owner×model cost cross-tab — only when it actually has attributed
          rows. */}
      {ownerCostRollupView && ownerCostRollupView.cells.length > 0 && (
        <OwnerCostCrosstab
          rollup={ownerCostRollupView}
          reconciliation={reconciliationView}
          registrySyncedAt={REGISTRY_SYNCED_AT}
        />
      )}

      {/* T16: Marker button + scoped export — visible on all sessions. */}
      <div className="flex items-center justify-end gap-2">
        <AdminExportButton compact defaultSessionId={sessionId} />
        <DropMarkerButton sessionId={sessionId} live={live} />
      </div>

      {/* Story / DAG / Spans toggle + content — HIGH #8: runId for deep-link badge */}
      <SessionViewToggle
        dag={dag}
        sessionId={sessionId}
        initialSegments={segments}
        live={live}
        runId={runId ?? undefined}
        markers={markers}
        qa={qa}
      />
    </div>
  );
}
