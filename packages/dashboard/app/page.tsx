export const dynamic = "force-dynamic";
export const revalidate = 0;

import Link from "next/link";
import { getSessionsWithSegmentsAndTraces, formatDuration } from "@/lib/queries-traces";
import { AutoRefresh } from "@/components/shared/auto-refresh";
import { SessionsAutoRefresh } from "@/components/shared/sessions-auto-refresh";
import { SessionTreeRow } from "@/components/traces/session-tree-row";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getRecentRunsAcrossProjects } from "@/lib/queries-runs";
import { getKnowledgeProjects } from "@/lib/queries-knowledge";
import type { KnowledgeProjectSummary } from "@/lib/queries-knowledge";
import type { CrossProjectRunRow } from "@/lib/queries-runs";
import type { SessionWithSegmentsAndTraces } from "@/lib/queries-traces";
import { RUN_STATUS_COLOR, type RunStatus } from "@/components/runs/run-tokens";
import { formatCost } from "@/lib/format-currency";
import { getHubStats } from "@/lib/queries-hub-stats";
import { StatStrip } from "@/components/hub/stat-strip";
import { NeedsAttention } from "@/components/hub/needs-attention";
import { OnboardingEmpty } from "@/components/hub/onboarding-empty";
import { LensHeader } from "@/components/shared/lens-header";

// ─── Aggregated home helpers ──────────────────────────────────────────────────

function RunStatusPill({ status }: { status: RunStatus }) {
  const token = RUN_STATUS_COLOR[status] ?? RUN_STATUS_COLOR["failed"];
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[10px] ${token.bg} ${token.border} border ${token.fg}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${token.dot}`} aria-hidden="true" />
      {status}
    </span>
  );
}

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    const diffMs = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  } catch {
    return "—";
  }
}

/**
 * SessionsHero — the full-width primary module of the Hub. Sessions are the
 * dominant object in real installs, so they get the hero slot: live sessions
 * pinned to the top, richer rows (duration, cost, relative time), up to 8 rows.
 */
function SessionsHero({ sessions }: { sessions: SessionWithSegmentsAndTraces[] }) {
  // "Live" mirrors session-tree-row: no endedAt AND span activity in the last
  // 2 minutes (the engine segmenter's idle-rotation default).
  const LIVENESS_WINDOW_MS = 2 * 60_000;
  const isLive = (s: SessionWithSegmentsAndTraces): boolean => {
    if (s.endedAt !== null || s.maxLastSpanAt == null) return false;
    return Date.now() - new Date(s.maxLastSpanAt).getTime() < LIVENESS_WINDOW_MS;
  };

  const sorted = [...sessions].sort((a, b) => Number(isLive(b)) - Number(isLive(a)));
  const liveCount = sorted.filter(isLive).length;

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm flex flex-col">
      <div className="px-4 py-3 border-b border-zinc-800 flex items-center gap-3 flex-wrap">
        <div className="min-w-0">
          <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Observability</p>
          <h2 className="text-sm font-semibold text-zinc-100 mt-0.5">Sessions</h2>
        </div>
        {liveCount > 0 && (
          <span className="num text-xs px-2 py-0.5 rounded-sm border whitespace-nowrap bg-emerald-950 border-emerald-800 text-emerald-400">
            {liveCount} live
          </span>
        )}
        <Link
          href="/traces"
          className="ml-auto text-xs text-indigo-400 hover:text-indigo-300 transition-colors whitespace-nowrap"
        >
          View all →
        </Link>
      </div>

      {sorted.length === 0 ? (
        <div className="px-4 py-4 flex items-center gap-3 flex-wrap">
          <span className="text-xs text-zinc-500">No sessions yet</span>
          <code className="font-mono text-[11px] text-indigo-400">
            OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319
          </code>
        </div>
      ) : (
        <div className="divide-y divide-zinc-800/60">
          {sorted.slice(0, 8).map((s) => {
            const live = isLive(s);
            const label = s.projectName ?? `#${s.sessionId.slice(0, 8)}`;
            return (
              <Link
                key={s.sessionId}
                href={`/sessions/${encodeURIComponent(s.sessionId)}`}
                className="flex items-center gap-4 px-4 py-2.5 hover:bg-zinc-800/40 transition-colors"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${live ? "bg-emerald-500 pulse-dot" : "bg-zinc-600"}`}
                  aria-hidden="true"
                />
                <div className="flex-1 min-w-0">
                  <span className="text-sm font-medium text-zinc-100 truncate block">{label}</span>
                  <span className="num text-[10px] text-zinc-500 truncate block">
                    #{s.sessionId.slice(0, 8)} · {s.totalSegments} segments · {s.totalSpans} spans
                  </span>
                </div>
                {live && <span className="text-[10px] text-emerald-400 flex-shrink-0">Live</span>}
                <span className="num text-xs text-zinc-400 w-16 text-right flex-shrink-0 hidden sm:block">
                  {formatDuration(s.totalDurationMs)}
                </span>
                <span className={`num text-xs w-16 text-right flex-shrink-0 ${(s.totalCostUsd ?? 0) > 0 ? "text-amber-400" : "text-zinc-500"}`}>
                  {s.totalCostUsd != null ? formatCost(s.totalCostUsd) : "—"}
                </span>
                <span className="text-[10px] text-zinc-500 w-20 text-right whitespace-nowrap flex-shrink-0 hidden md:block">
                  {formatRelative(s.startedAt)}
                </span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Adaptive lens modules — a lens with no items renders as a single compact row
 * with one CTA (never a full-height card announcing emptiness); a lens with
 * items expands to a compact card capped at 3 rows.
 */
function RunsModule({ runs }: { runs: CrossProjectRunRow[] }) {
  if (runs.length === 0) {
    return (
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-3 flex items-center gap-3 flex-wrap">
        <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Orchestrator · Missions</p>
        <span className="text-xs text-zinc-500">No missions yet</span>
        <Link href="/runs/new" className="ml-auto text-xs text-indigo-400 hover:text-indigo-300 transition-colors whitespace-nowrap">
          + New Mission →
        </Link>
      </div>
    );
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm flex flex-col">
      <div className="px-4 py-3 border-b border-zinc-800 flex items-center gap-3 flex-wrap">
        <div className="min-w-0">
          <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Orchestrator</p>
          <h2 className="text-sm font-semibold text-zinc-100 mt-0.5">Missions</h2>
        </div>
        <Link href="/runs" className="ml-auto text-xs text-indigo-400 hover:text-indigo-300 transition-colors whitespace-nowrap">
          View all →
        </Link>
      </div>
      <div className="flex-1 divide-y divide-zinc-800/60">
        {runs.slice(0, 3).map((r) => (
          <Link
            key={r.id}
            href={`/runs/${encodeURIComponent(r.id)}`}
            className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/40 transition-colors"
          >
            <RunStatusPill status={r.status as RunStatus} />
            <span className="flex-1 text-xs text-zinc-300 truncate">{r.goal}</span>
            <span className="text-[10px] text-zinc-500 whitespace-nowrap">{formatRelative(r.startedAt ?? r.createdAt)}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

function KnowledgeModule({ projects }: { projects: KnowledgeProjectSummary[] }) {
  if (projects.length === 0) {
    return (
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-3 flex items-center gap-3 flex-wrap">
        <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Knowledge · Projects</p>
        <span className="text-xs text-zinc-500">No calibrated projects yet</span>
        <Link href="/knowledge" className="ml-auto text-xs text-indigo-400 hover:text-indigo-300 transition-colors whitespace-nowrap">
          Calibrate →
        </Link>
      </div>
    );
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm flex flex-col">
      <div className="px-4 py-3 border-b border-zinc-800 flex items-center gap-3 flex-wrap">
        <div className="min-w-0">
          <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Knowledge</p>
          <h2 className="text-sm font-semibold text-zinc-100 mt-0.5">Projects</h2>
        </div>
        <Link href="/knowledge" className="ml-auto text-xs text-indigo-400 hover:text-indigo-300 transition-colors whitespace-nowrap">
          View all →
        </Link>
      </div>
      <div className="flex-1 divide-y divide-zinc-800/60">
        {projects.slice(0, 3).map((p) => (
          <Link
            key={p.projectId}
            href={`/knowledge/${encodeURIComponent(p.projectId)}`}
            className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/40 transition-colors"
          >
            <span className="flex-1 text-xs text-zinc-300 truncate">{p.name}</span>
            <span className="num text-[10px] text-zinc-500 whitespace-nowrap">{p.calibrateCount} cal · {p.planCount} plan</span>
            <span className="text-[10px] text-zinc-500 whitespace-nowrap">{formatRelative(p.lastCalibratedAt)}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function HubPage() {
  const orchestrate = orchestrateUiEnabled();

  if (orchestrate) {
    // Flag ON: aggregated dashboard home across all three lenses (#22).
    const [runs, sessions, knowledgeProjects, hubStats] = await Promise.all([
      getRecentRunsAcrossProjects(10),
      getSessionsWithSegmentsAndTraces({ limit: 10 }),
      getKnowledgeProjects(),
      getHubStats(),
    ]);

    // Fresh-install state: all three lenses are empty → show onboarding
    // (and nothing else — a wall of zero tiles above "Welcome" undercuts it).
    const isEmpty = runs.length === 0 && sessions.length === 0 && knowledgeProjects.length === 0;

    return (
      <div className="p-4 md:p-6 space-y-5 animate-enter">
        <SessionsAutoRefresh fallbackMs={10000} />

        <LensHeader
          group="Hub"
          title="Overview"
          subtitle="Sessions, runs, and cost at a glance."
        />

        {isEmpty ? (
          <OnboardingEmpty />
        ) : (
          <>
            {/* Answer strip: live? cost? failures? */}
            <StatStrip stats={hubStats} />

            {/* Actionable events — a single quiet line when nothing needs a look */}
            <NeedsAttention runs={runs} />

            {/* Sessions are the primary object — full-width hero */}
            <SessionsHero sessions={sessions} />

            {/* Secondary lenses: compact cards with data, single CTA rows without */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <RunsModule runs={runs} />
              <KnowledgeModule projects={knowledgeProjects} />
            </div>
          </>
        )}
      </div>
    );
  }

  // Flag OFF: unchanged Hub page (HARD INVARIANT — do not modify this path).
  const sessions = await getSessionsWithSegmentsAndTraces({ limit: 50 });

  return (
    <div className="p-6 space-y-6 animate-enter">
      <AutoRefresh intervalMs={5000} />

      <div>
        <h1 className="text-lg font-semibold text-zinc-100">Hub</h1>
        <p className="text-xs text-zinc-500 mt-1">
          Projects and sessions — click any session to open the DAG / Story view
        </p>
      </div>

      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-b border-zinc-800 text-[9px] text-zinc-600 uppercase tracking-widest">
          <span className="w-3 flex-shrink-0" />
          <span className="flex-1">Project / Session</span>
          <span className="w-24 text-right">Segments</span>
          <span className="w-16 text-right hidden sm:block">Spans</span>
          <span className="w-20 text-right hidden sm:block">Duration</span>
          <span className="w-16 text-right hidden sm:block">Cost</span>
          <span className="w-28 text-right hidden md:block">Last activity</span>
        </div>

        {sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 space-y-4">
            <div className="w-12 h-12 rounded-full bg-zinc-950 border border-zinc-800 flex items-center justify-center">
              <span className="text-zinc-600 text-xl">⊙</span>
            </div>
            <div className="text-center space-y-2 max-w-sm">
              <p className="text-sm font-medium text-zinc-400">No sessions yet</p>
              <p className="text-xs text-zinc-600">
                Run a Claude Code session with{" "}
                <code className="font-mono text-indigo-400">
                  OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319
                </code>{" "}
                to capture the first one.
              </p>
            </div>
          </div>
        ) : (
          <div role="list" aria-label="Sessions">
            {sessions.map((session) => (
              <SessionTreeRow key={session.sessionId} session={session} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
