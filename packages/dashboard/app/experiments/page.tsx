// ─── /experiments — T11 ───────────────────────────────────────────────────────
// Side-by-side experiment comparison page.
// US-1: two label pickers, date-range control, compare table, workflow panel.
// EC-2: empty state when no labels exist.
// SC-1: labels appear within one page load after ingest.

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { Suspense } from "react";
import { ExperimentsClient } from "./experiments-client";
import { listExperimentLabels } from "@/lib/queries-sessions";
import { AdminExportButton } from "@/components/experiments/launch-tagged-session-modal";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { LensHeader } from "@/components/shared/lens-header";

interface PageProps {
  searchParams: Promise<{ left?: string; right?: string; since?: string; include_archived?: string }>;
}

export default async function ExperimentsPage({ searchParams }: PageProps) {
  const params = await searchParams;

  // Direct DB query — avoids server-side self-fetch anti-pattern and the port-3000 bug.
  let labels: Array<{ label: string; traceCount: number; firstSeen: string; lastSeen: string }> = [];
  try {
    const since = params.since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const includeArchived = params.include_archived === "true";
    labels = await listExperimentLabels(since, includeArchived);
  } catch {
    // DB not yet available — render client shell with empty labels
  }

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Uniform lens header (flag on) / legacy header (flag off — invariant) */}
      {orchestrateUiEnabled() ? (
        <LensHeader
          group="Observability"
          title="Experiments"
          subtitle="Compare two experiment labels side-by-side to make data-backed keep/kill decisions."
          action={<AdminExportButton compact defaultExperiment={params.left ?? params.right ?? ""} />}
        />
      ) : (
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl font-semibold text-zinc-100">Experiments</h1>
            <p className="text-xs text-zinc-500">
              Compare two experiment labels side-by-side to make data-backed keep/kill decisions.
            </p>
          </div>
          <AdminExportButton compact defaultExperiment={params.left ?? params.right ?? ""} />
        </div>
      )}

      <Suspense fallback={
        <div className="flex items-center gap-2 py-8 text-xs text-zinc-500">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-zinc-700 animate-pulse" />
          Loading…
        </div>
      }>
        <ExperimentsClient
          initialLabels={labels}
          initialLeft={params.left ?? null}
          initialRight={params.right ?? null}
          initialSince={params.since ?? null}
        />
      </Suspense>
    </div>
  );
}
