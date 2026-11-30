/**
 * /project/[id]/orchestrate — Orchestrate tab page.
 *
 * Composes RunComposer + RunList.
 * EC-7: fetches the active run for the project server-side to pass to RunComposer.
 * On run creation, client navigates to /runs/:runId.
 */

import Link from "next/link";
import { notFound } from "next/navigation";
import { getProjectById, getProjectGitState } from "@/lib/queries";
import { getRunsForProject, getActiveRunForProject, getLatestSessionForProject } from "@/lib/queries-runs";
import { TabBar } from "@/components/project/tab-bar";
import { RunComposerWrapper } from "@/components/runs/run-composer-wrapper";
import { RunList } from "@/components/runs/run-list";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import type { RunSummaryRow } from "@/components/runs/run-list";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface OrchestratePageProps {
  params: Promise<{ id: string }>;
}

function ProjectMissingCard({ id }: { id: string }) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-6 space-y-3">
      <p className="text-sm font-medium text-zinc-200">Project not found</p>
      <p className="text-xs text-zinc-500 leading-relaxed">
        No project with id <code className="font-mono text-zinc-400">{id}</code>. Open the{" "}
        <Link href="/" className="text-indigo-400 hover:text-indigo-300">
          {orchestrateUiEnabled() ? "Observability" : "Hub"}
        </Link>{" "}
        to pick a project.
      </p>
    </div>
  );
}

export default async function ProjectOrchestratePage({ params }: OrchestratePageProps) {
  if (!orchestrateUiEnabled()) notFound();

  const { id: rawId } = await params;
  // Slug project ids (owner/repo, #112) arrive percent-encoded in the URL.
  const id = decodeURIComponent(rawId);
  const project = await getProjectById(id);

  const header = (projectName: string) => (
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
          href={`/project/${encodeURIComponent(id)}`}
          className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
        >
          {projectName}
        </Link>
        <span className="text-xs text-zinc-700">/</span>
        <span className="text-xs text-zinc-400">Orchestrate</span>
      </div>
      <h1 className="text-xl font-semibold text-zinc-100">{projectName}</h1>
      <TabBar id={id} active="orchestrate" />
    </div>
  );

  if (!project) {
    return (
      <div className="p-6 space-y-6 animate-enter">
        {header(id)}
        <ProjectMissingCard id={id} />
      </div>
    );
  }

  const projectName = project.name;

  // Server-side: fetch active run (EC-7), recent runs, git state, latest session
  const [activeRun, recentRuns, gitState, latestSession] = await Promise.all([
    getActiveRunForProject(id),
    getRunsForProject(id, "all", 50),
    getProjectGitState(project.path ?? ""),
    getLatestSessionForProject(id),
  ]);

  const activeRunInfo = activeRun
    ? { runId: activeRun.id, goal: activeRun.goal, status: activeRun.status }
    : null;

  function toIso(d: Date | string | null | undefined): string | null {
    if (!d) return null;
    if (typeof d === "string") return d;
    return d.toISOString();
  }

  const runRows: RunSummaryRow[] = recentRuns.map((r) => ({
    id: r.id,
    goal: r.goal,
    status: r.status as RunSummaryRow["status"],
    // Cloud runs historically lacked started_at (fixed in remote-run-advancer);
    // fall back to created_at so STARTED never renders as a dash for real runs.
    startedAt: toIso(r.startedAt ?? r.createdAt),
    endedAt: toIso(r.endedAt),
    costUsd: r.costUsd,
    currentPhase: null,
  }));

  return (
    <div className="p-6 space-y-6 animate-enter">
      {header(projectName)}
      <RunComposerWrapper
        projectId={id}
        projectName={projectName}
        activeRun={activeRunInfo}
        gitState={gitState}
        latestSession={latestSession}
      />
      <RunList projectId={id} initialRuns={runRows} />
    </div>
  );
}
