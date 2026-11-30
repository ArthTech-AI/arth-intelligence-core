/**
 * queries-findings — server-side read of a cloud run's parsed findings.
 * Thin wrapper over the engine FindingsRepo singleton.
 */

import "server-only";
import { sql } from "drizzle-orm";
import type { FindingsDoc } from "@arth/shared";
import { getFindingsRepo, getEngineDb } from "@/lib/runs-runtime";

export async function getCloudFindings(runId: string): Promise<FindingsDoc | null> {
  const row = await getFindingsRepo().getByRun(runId);
  return (row?.parsed as FindingsDoc | undefined) ?? null;
}

/** Lightweight feasibility summary for a run (kind + feasibility only). */
export interface RunFeasibility {
  kind: string | null;
  feasibility: string | null;
}

/**
 * Batch-read just the `kind` + `feasibility` fields for many runs in ONE query.
 *
 * The planning overview only needs these two scalar fields per feature, but a
 * full `getCloudFindings()` deserializes the entire parsed findings doc (up to
 * ~200 kB each) — doing that N times (one per feature) is the dominant latency
 * on the Knowledge planning overview (#181). This selects only the two fields
 * via a single `run_id = ANY(...)` query, returning a Map keyed by run id.
 */
export async function getFeasibilityByRun(
  runIds: readonly string[],
): Promise<Map<string, RunFeasibility>> {
  const out = new Map<string, RunFeasibility>();
  if (runIds.length === 0) return out;
  const db = getEngineDb();
  const idList = sql.join(runIds.map((id) => sql`${id}`), sql`, `);
  const rows = await db.execute<{ run_id: string; kind: string | null; feasibility: string | null }>(
    sql`SELECT run_id,
               parsed->>'kind' AS kind,
               parsed->>'feasibility' AS feasibility
        FROM cloud_findings
        WHERE run_id IN (${idList})`,
  );
  for (const r of rows) {
    out.set(r.run_id, { kind: r.kind ?? null, feasibility: r.feasibility ?? null });
  }
  return out;
}
