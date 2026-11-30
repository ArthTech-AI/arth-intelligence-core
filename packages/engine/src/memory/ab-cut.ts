/**
 * Memory A/B cut (Phase 3) — compares runs launched with arth-memory attached
 * (options.memoryAttached=true, stamped at launch) against memory-absent runs:
 * success rate, cost, duration. This is the acceptance surface for "did the
 * memory feed actually help".
 */

import { sql } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";

export interface MemoryAbArm {
  runs: number;
  succeeded: number;
  successRate: number | null;
  avgCostUsd: number | null;
  avgDurationSecs: number | null;
}

export interface MemoryAbCut {
  memoryFed: MemoryAbArm;
  memoryAbsent: MemoryAbArm;
}

const EMPTY: MemoryAbArm = {
  runs: 0, succeeded: 0, successRate: null, avgCostUsd: null, avgDurationSecs: null,
};

export async function getMemoryAbCut(db: EngineDb): Promise<MemoryAbCut> {
  try {
    const rows = (await db.execute(sql`
      SELECT
        COALESCE((options->>'memoryAttached')::boolean, false) AS memory_fed,
        COUNT(*)::int                                          AS runs,
        COUNT(*) FILTER (WHERE status = 'completed')::int      AS succeeded,
        AVG(cost_usd)::float                                   AS avg_cost_usd,
        AVG(EXTRACT(EPOCH FROM (ended_at - started_at)))::float AS avg_duration_secs
      FROM runs
      WHERE status IN ('completed', 'failed', 'cancelled')
      GROUP BY 1
    `)) as unknown as Array<{
      memory_fed: boolean;
      runs: number;
      succeeded: number;
      avg_cost_usd: number | null;
      avg_duration_secs: number | null;
    }>;
    const toArm = (r?: (typeof rows)[number]): MemoryAbArm =>
      r
        ? {
            runs: r.runs,
            succeeded: r.succeeded,
            successRate: r.runs > 0 ? r.succeeded / r.runs : null,
            avgCostUsd: r.avg_cost_usd,
            avgDurationSecs: r.avg_duration_secs,
          }
        : { ...EMPTY };
    return {
      memoryFed: toArm(rows.find((r) => r.memory_fed)),
      memoryAbsent: toArm(rows.find((r) => !r.memory_fed)),
    };
  } catch {
    return { memoryFed: { ...EMPTY }, memoryAbsent: { ...EMPTY } };
  }
}
