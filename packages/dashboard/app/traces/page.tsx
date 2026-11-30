export const dynamic = "force-dynamic";
export const revalidate = 0;

import { redirect } from "next/navigation";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getSessionsWithSegmentsAndTraces } from "@/lib/queries-traces";
import { SessionsAutoRefresh } from "@/components/shared/sessions-auto-refresh";
import { LensHeader } from "@/components/shared/lens-header";
import { SessionsTable } from "@/components/observability/sessions-table";

/**
 * Observability lens — the full project/session list.
 *
 * Flag OFF: the Hub at `/` already IS this list, so redirect old `/traces`
 * bookmarks there (default product unchanged).
 * Flag ON: `/` is the aggregated cross-lens summary (#22), so the full session
 * list needs its own home — here. The Observability nav item and the home's
 * "View all sessions →" link both point at `/traces`.
 */
export default async function ObservabilityPage() {
  if (!orchestrateUiEnabled()) redirect("/");

  const sessions = await getSessionsWithSegmentsAndTraces({ limit: 50 });

  return (
    <div className="p-6 space-y-6 animate-enter">
      <SessionsAutoRefresh fallbackMs={5000} />
      <LensHeader
        group="Observability"
        title="Sessions"
        subtitle="Projects and sessions — click any session to open the DAG / Story view"
      />
      <SessionsTable sessions={sessions} />
    </div>
  );
}
