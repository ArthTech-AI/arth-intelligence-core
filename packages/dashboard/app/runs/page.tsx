/**
 * /runs — Run history across all projects (#90).
 *
 * History list only — to start a new run, see /runs/new.
 * Filter chips: all | active | completed.
 */

import Link from "next/link";
import { notFound } from "next/navigation";
import { getRecentRunsAcrossProjects } from "@/lib/queries-runs";
import { RunListHub } from "@/components/runs/run-list-hub";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { LensHeader } from "@/components/shared/lens-header";
import { RunsListCloudEntry } from "@arth/ee-slots";
import type { RunStatus } from "@/components/runs/run-tokens";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type StatusFilter = "all" | "active" | "completed";

interface RunsPageProps {
  searchParams: Promise<{ status?: string }>;
}

function toStatusFilter(raw: string | undefined): StatusFilter {
  if (raw === "active" || raw === "completed") return raw;
  return "all";
}

export default async function RunsPage({ searchParams }: RunsPageProps) {
  if (!orchestrateUiEnabled()) notFound();

  const { status: statusRaw } = await searchParams;
  const statusFilter = toStatusFilter(statusRaw);

  const runs = await getRecentRunsAcrossProjects(
    50,
    statusFilter === "all" ? undefined : statusFilter,
  );

  function toIso(d: Date | string | null | undefined): string | null {
    if (!d) return null;
    if (typeof d === "string") return d;
    return d.toISOString();
  }

  const runRows = runs.map((r) => ({
    id: r.id,
    goal: r.goal,
    status: r.status as RunStatus,
    startedAt: toIso(r.startedAt ?? r.createdAt),
    endedAt: toIso(r.endedAt),
    costUsd: r.costUsd,
    currentPhase: null as string | null,
    projectName: r.projectName,
    projectId: r.projectId,
  }));

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Uniform lens header — Missions is a top-level Orchestrator lens, not under Observability */}
      <LensHeader
        group="Orchestrator"
        title="Missions"
        subtitle="Past and active missions across all registered projects."
        action={
          <div className="flex items-center gap-2">
            {RunsListCloudEntry && <RunsListCloudEntry />}
            <Link
              href="/runs/new"
              className="px-3 py-1.5 rounded-sm text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-500 transition-colors"
              data-testid="runs-page-new-run"
            >
              + New Mission
            </Link>
          </div>
        }
      />

      {/* Status filter chips */}
      <div className="flex items-center gap-2" role="group" aria-label="Filter missions by status">
        {(["all", "active", "completed"] as const).map((f) => (
          <Link
            key={f}
            href={f === "all" ? "/runs" : `/runs?status=${f}`}
            className={`px-3 py-1 rounded-sm text-xs font-medium border transition-colors ${
              statusFilter === f
                ? "bg-indigo-700 border-indigo-600 text-white"
                : "bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-zinc-200 hover:border-zinc-600"
            }`}
            aria-current={statusFilter === f ? "true" : undefined}
          >
            {f === "all" ? "All" : f === "active" ? "Active" : "Completed"}
          </Link>
        ))}
      </div>

      {runRows.length === 0 ? (
        <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-8 flex flex-col items-center text-center space-y-3">
          <span className="text-zinc-700 text-2xl" aria-hidden="true">⊙</span>
          <p className="text-sm font-medium text-zinc-300">No missions yet</p>
          <p className="text-xs text-zinc-500 max-w-md">
            Click &ldquo;+ New Mission&rdquo; to kick off your first one. Arth will drive the full
            planning → implement → qa → review → ship chain via Claude Code.
          </p>
          <Link
            href="/runs/new"
            className="mt-1 px-3 py-1.5 rounded-sm text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-500 transition-colors"
          >
            + Start your first mission
          </Link>
        </div>
      ) : (
        <RunListHub runs={runRows} />
      )}
    </div>
  );
}
