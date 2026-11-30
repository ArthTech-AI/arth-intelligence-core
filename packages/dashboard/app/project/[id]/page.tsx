import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { SessionActivity } from "@/components/orchestrator/session-activity";
import { VelocityHero } from "@/components/dashboard/velocity-hero";
import { TodaySummary } from "@/components/dashboard/today-summary";
import { NextAction } from "@/components/dashboard/next-action";
import { EmptyState } from "@/components/shared/empty-state";
import { AutoRefresh } from "@/components/shared/auto-refresh";
import { TabBar } from "@/components/project/tab-bar";
import { IntegrationsCard } from "@/components/dashboard/integrations-card";
import { RoutingPanel } from "@/components/observability/routing-panel";
import {
  getProjectById,
  getMergedProjectSessions,
  getProjectGitState,
  getVelocityScore,
  getCoachingInsights,
} from "@/lib/queries";

// Force dynamic rendering — no caching, always fresh data
export const dynamic = "force-dynamic";
export const revalidate = 0;

// ── Types ─────────────────────────────────────────────────────────────────────

interface ProjectPageProps {
  params: Promise<{ id: string }>;
}

// ── Cold-start onboarding card (0 sessions) ───────────────────────────────────

function OnboardingCard({ projectName }: { projectName: string }) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-6 space-y-3">
      <p className="text-sm font-medium text-zinc-200">Get started with {projectName}</p>
      <p className="text-xs text-zinc-500 leading-relaxed">
        Run a Claude Code session in this project directory to start tracking velocity,
        outcomes, and coaching insights.
      </p>
      <code className="block text-xs font-mono text-indigo-400 bg-zinc-950 border border-zinc-800 rounded-sm px-3 py-2">
        arth record all
      </code>
      <p className="text-xs text-zinc-500">Then open this dashboard to see your session activity</p>
    </div>
  );
}

// ── Ingest hint (sessions exist but no facets) ────────────────────────────────

function IngestHint({ hasAnyFacets, hasSessions }: { hasAnyFacets: boolean; hasSessions: boolean }) {
  if (hasAnyFacets) return null;
  if (hasSessions) {
    return (
      <p className="text-xs text-zinc-600 font-mono">
        Session insights appear automatically after sessions complete.
      </p>
    );
  }
  return (
    <p className="text-xs text-zinc-600 font-mono">
      Run <span className="text-zinc-400">arth record all</span> in your project directory to import sessions
    </p>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default async function ProjectPage({ params }: ProjectPageProps) {
  const { id: rawId } = await params;
  // Slug project ids (owner/repo, #112) arrive percent-encoded in the URL.
  const id = decodeURIComponent(rawId);

  const project = await getProjectById(id);
  const projectName = project?.name ?? id;
  const projectPath = project?.path ?? "";

  // Fetch all data server-side in parallel
  const [sessionSnapshots, gitState, velocity, insights] = await Promise.all([
    getMergedProjectSessions(projectPath, project?.id ?? ""),
    getProjectGitState(projectPath),
    project ? getVelocityScore(project.id) : null,
    project ? getCoachingInsights(project.id) : [],
  ]);

  // Compute today stats inline from already-fetched snapshots
  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  const todaySessions = sessionSnapshots.filter((s) => new Date(s.startTime) >= todayMidnight);
  const todayStats = {
    sessionsToday: todaySessions.length,
    costToday: todaySessions.reduce((sum, s) => sum + (s.costUsd ?? 0), 0),
    durationSecsToday: todaySessions.reduce((sum, s) => sum + (s.elapsedSecs ?? 0), 0),
  };

  const hasNoSessions = sessionSnapshots.length === 0 && (!velocity || velocity.sessionCount === 0);

  // Determine if any sessions have facets data (for ingest hint)
  const hasAnyFacets = sessionSnapshots.some((s) => s.facets != null);

  return (
    <div className="p-6 space-y-6 animate-enter">
      <AutoRefresh intervalMs={30000} />

      {/* Breadcrumb + header */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <Link
            href="/"
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            {orchestrateUiEnabled() ? "Observability" : "Hub"}
          </Link>
          <span className="text-xs text-zinc-700">/</span>
          <span className="text-xs text-zinc-400">
            {projectName}
          </span>
        </div>
        <h1 className="text-xl font-semibold text-zinc-100">
          {projectName}
        </h1>

        <TabBar id={id} active="today" />
      </div>

      {/* Cold-start: no sessions at all */}
      {hasNoSessions ? (
        <OnboardingCard projectName={projectName} />
      ) : (
        <div className="space-y-6">
          {/* Today summary strip */}
          <TodaySummary
            sessionsToday={todayStats.sessionsToday}
            costToday={todayStats.costToday}
            durationSecsToday={todayStats.durationSecsToday}
            velocity={velocity}
          />

          {/* Velocity Score hero */}
          {velocity && <VelocityHero velocity={velocity} />}

          {/* Next Action coaching cards (only when insights exist) */}
          {insights.length > 0 && <NextAction insights={insights} />}

          {/* Ingest hint when no facets data yet */}
          <IngestHint hasAnyFacets={hasAnyFacets} hasSessions={sessionSnapshots.length > 0} />

          {/* Integrations status + Routing panel (hidden when nothing is configured) */}
          <IntegrationsCard />
          <RoutingPanel projectId={id} />

          {/* Session list */}
          {sessionSnapshots.length === 0 ? (
            <div className="bg-zinc-900 border border-zinc-800 rounded-sm">
              <EmptyState
                title="No recent sessions"
                hint="Run a Claude Code session to start tracking"
              />
            </div>
          ) : (
            <SessionActivity
              sessions={sessionSnapshots}
              gitState={gitState}
              projectPath={projectPath}
            />
          )}
        </div>
      )}
    </div>
  );
}
