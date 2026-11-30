/**
 * /runs/[runId] — Run detail page.
 *
 * Fetches run data server-side and composes RunDetail.
 * DS-9: Browser tab title updates client-side in RunDetail from latest narration.
 * HIGH #6: Threads shipSummary, redTeamFindings, planMarkdown, flagRegistry,
 *          presentPhases, and recentNarration into RunDetail.
 */

import Link from "next/link";
import { notFound } from "next/navigation";
import { getRunDetail, getObservabilitySessionForRun } from "@/lib/queries-runs";
import { RunDetail } from "@/components/runs/run-detail";
import { EmptyState } from "@/components/shared/empty-state";
import { isCloudRun } from "@arth/engine";
import { CloudRunView } from "@arth/ee-slots";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import type { RunDetailData, RunDetailPhase, RunDetailQuestion } from "@/components/runs/run-detail";
import type { RunPhaseStatus } from "@/components/runs/run-tokens";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface RunPageProps {
  params: Promise<{ runId: string }>;
}

export default async function RunPage({ params }: RunPageProps) {
  if (!orchestrateUiEnabled()) notFound();

  const { runId } = await params;

  const detail = await getRunDetail(runId);
  if (!detail) {
    notFound();
  }

  const { run, phases, openQuestions, shipSummary, redTeamFindings, planMarkdown, flagRegistry, presentPhases, recentNarration } = detail;

  // Map DB rows to UI types
  function toIso(d: Date | string | null | undefined): string | null {
    if (!d) return null;
    if (typeof d === "string") return d;
    return d.toISOString();
  }

  const runData: RunDetailData = {
    id: run.id,
    projectId: run.projectId,
    goal: run.goal,
    status: run.status as RunDetailData["status"],
    currentPhaseId: run.currentPhaseId ?? null,
    shipGateConfirmed: Boolean(run.shipGateConfirmed),
    shipGateLockedAt: toIso(run.shipGateLockedAt),
    costUsd: run.costUsd,
    startedAt: toIso(run.startedAt),
    endedAt: toIso(run.endedAt),
    options: (run.options as Record<string, unknown>) ?? {},
  };

  const phaseData: RunDetailPhase[] = phases.map((p) => ({
    id: p.id,
    phase: p.phase,
    phaseIdx: p.phaseIdx,
    status: p.status as RunPhaseStatus,
    gateType: p.gateType ?? null,
    gateState: p.gateState ?? null,
    sessionId: p.sessionId ?? null,
    startedAt: toIso(p.startedAt),
    endedAt: toIso(p.endedAt),
    costUsd: p.costUsd ?? 0,
    summary: p.summary ?? null,
  }));

  // DB stores choices as string[] (jsonb). Component expects [{value, label}].
  // Map string entries to objects; pass through if already in object shape.
  function normalizeChoices(
    raw: unknown,
  ): Array<{ value: string; label?: string }> | null {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    return raw.map((c) => {
      if (typeof c === "string") return { value: c, label: c };
      if (c && typeof c === "object" && "value" in c) {
        const obj = c as { value: string; label?: string };
        return { value: obj.value, label: obj.label ?? obj.value };
      }
      return { value: String(c), label: String(c) };
    });
  }

  const questionData: RunDetailQuestion[] = openQuestions.map((q) => ({
    id: q.id,
    question: q.question,
    choices: normalizeChoices(q.choices),
    defaultChoice: q.defaultChoice ?? null,
    status: q.status as RunDetailQuestion["status"],
    answer: q.answer ?? null,
  }));

  // Map recentNarration rows to InitialNarration shape
  const initialNarration = recentNarration.map((r) => ({
    id: r.id,
    kind: r.kind,
    payload: r.payload as Record<string, unknown>,
    seq: typeof r.seq === "bigint" ? Number(r.seq) : (r.seq as number),
    createdAt: toIso(r.createdAt) ?? new Date().toISOString(),
  }));

  // #97: surface observability links once the OTel bridge has populated rows.
  // Phases carry sessionId from onSessionId (in-process runs); the first non-null
  // one is the canonical SDK session. Cloud runs don't stamp phase.sessionId — the
  // remote bridge links the session on sessions_v1 instead — so fall back to that
  // so the run→Session/Story/DAG cross-links work for cloud calibrate/planning too.
  const observabilitySessionId =
    phaseData.find((p) => p.sessionId)?.sessionId ??
    (await getObservabilitySessionForRun(runId));

  // Cloud calibrate/planning runs render through the `CloudRunView` slot: the team
  // edition plugs in the Control Room / Recap; core shows a team-feature empty state.
  const cloudRun = isCloudRun((run.options as Record<string, unknown> | null) ?? {});

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Breadcrumb */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <Link
            href="/"
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            {orchestrateUiEnabled() ? "Observability" : "Hub"}
          </Link>
          <span className="text-xs text-zinc-700">/</span>
          <Link
            href={`/project/${encodeURIComponent(run.projectId)}/orchestrate`}
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Orchestrate
          </Link>
          <span className="text-xs text-zinc-700">/</span>
          <span className="text-xs text-zinc-400 font-mono">{runId.slice(0, 8)}&hellip;</span>
        </div>
        <div className="flex items-start justify-between gap-4">
          <h1 className="text-xl font-semibold text-zinc-100 truncate">
            {run.goal.slice(0, 80)}{run.goal.length > 80 ? "…" : ""}
          </h1>
          {observabilitySessionId && (
            <div className="flex items-center gap-2 shrink-0">
              <Link
                href={`/sessions/${encodeURIComponent(observabilitySessionId)}`}
                className="text-xs px-2 py-1 rounded border border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors"
                title="Open this run's session in Hub view"
              >
                Session
              </Link>
              <Link
                href={`/sessions/${encodeURIComponent(observabilitySessionId)}?view=story`}
                className="text-xs px-2 py-1 rounded border border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors"
                title="View the story timeline for this run"
              >
                Story
              </Link>
              <Link
                href={`/sessions/${encodeURIComponent(observabilitySessionId)}?view=dag`}
                className="text-xs px-2 py-1 rounded border border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors"
                title="View the agent/tool DAG for this run"
              >
                DAG
              </Link>
            </div>
          )}
        </div>
      </div>

      {/* Cloud calibrate/planning runs → CloudRunView slot; orchestrate runs → RunDetail. */}
      {cloudRun ? (
        CloudRunView ? (
          <CloudRunView run={run} />
        ) : (
          <EmptyState
            variant="team-feature"
            what="cloud run control room"
            description="This run was started in the team edition. Its recorded data is shown on this page. Live control and recap are available in the team edition."
          />
        )
      ) : (
        <RunDetail
          initialRun={runData}
          initialPhases={phaseData}
          initialQuestions={questionData}
          initialNarration={initialNarration}
          shipSummary={shipSummary}
          redTeamFindings={redTeamFindings}
          planMarkdown={planMarkdown}
          flagRegistry={flagRegistry}
          presentPhases={presentPhases}
        />
      )}
    </div>
  );
}
