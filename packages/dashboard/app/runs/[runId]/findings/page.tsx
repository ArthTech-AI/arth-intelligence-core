/**
 * /runs/[runId]/findings — the cloud run's findings page (the terminal "wow").
 *
 * Rendered once, in the Orchestrator lens. Shows the structured calibrate
 * profile/knowledge or planning PRD + design spec parsed from the sandbox's
 * uploaded artifacts.
 *
 * Core edition: a stored findings doc renders in the core FindingsView; with no
 * doc, a cloud-kind run shows the team-feature empty state and any other run 404s.
 * Team edition: gated by ARTH_CLOUD_RUNS_ENABLED (404 when off), and a missing
 * doc shows the "No findings yet" message, exactly as before the ee seams.
 */

import { notFound } from "next/navigation";
import { EDITION, cloudRunsEnabled } from "@arth/ee-slots";
import { isCloudRun } from "@arth/engine";
import { getRunsRepo } from "@/lib/runs-runtime";
import { EmptyState } from "@/components/shared/empty-state";
import Link from "next/link";
import { getCloudFindings } from "@/lib/queries-findings";
import { getObservabilitySessionForRun } from "@/lib/queries-runs";
import { CloudFindingsView } from "@/components/findings/findings-view";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ runId: string }>;
}

export default async function CloudFindingsPage({ params }: PageProps) {
  const isTeam = EDITION.edition === "team";
  if (isTeam && !cloudRunsEnabled()) notFound();
  const { runId } = await params;
  const doc = await getCloudFindings(runId);
  // No stored doc in core: only a cloud-kind run gets the empty state, a local run 404s.
  let cloudKindRun = false;
  if (!doc && !isTeam) {
    const run = await getRunsRepo().getRun(runId);
    cloudKindRun = !!run && isCloudRun((run.options as Record<string, unknown> | null) ?? {});
    if (!cloudKindRun) notFound();
  }
  // #9: link to the run's ACTUAL session id, not the runId (which 404s).
  const sessionId = await getObservabilitySessionForRun(runId);

  return (
    <main className="mx-auto max-w-5xl px-6 py-8">
      <nav className="mb-6 flex items-center gap-3 text-xs text-neutral-500">
        <Link href={`/runs/${runId}`} className="hover:text-neutral-300">
          ← Back to run
        </Link>
        {sessionId && (
          <>
            <span aria-hidden>·</span>
            <Link href={`/sessions/${encodeURIComponent(sessionId)}?view=dag`} className="hover:text-neutral-300">
              Analyze in Intelligence →
            </Link>
          </>
        )}
      </nav>

      {doc ? (
        <CloudFindingsView doc={doc} runId={runId} showDigest={isTeam} />
      ) : cloudKindRun ? (
        <EmptyState
          variant="team-feature"
          what="cloud findings"
          description="This cloud run has no stored findings document in this installation."
        />
      ) : (
        <div className="rounded-md border border-neutral-800 bg-neutral-900/40 px-6 py-16 text-center">
          <p className="text-sm text-neutral-400">
            No findings yet — they appear here once the run finishes and uploads its output.
          </p>
        </div>
      )}
    </main>
  );
}
