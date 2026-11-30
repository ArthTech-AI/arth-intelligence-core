/**
 * queries-hub-stats.ts — compact aggregate stats for the Hub command-center.
 *
 * Four cheap COUNT/SUM queries run in parallel via Promise.all. All filters
 * target today's midnight boundary and indexed columns so latency stays low.
 *
 * Resilient: returns zero-valued defaults on any DB error.
 */

import "server-only";
import { sql } from "drizzle-orm";
import { ACTIVE_STATUSES } from "@arth/engine";
import { getDb } from "@/lib/db";
import { utcIso } from "@/lib/db-time";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HubStats {
  /** Number of sessions started since midnight local time. */
  sessionsToday: number;
  /** True if any session has no ended_at (is still live). */
  hasLiveSessions: boolean;
  /** Number of sessions with no ended_at (still live). */
  liveSessionsCount: number;
  /** Sum of total_cost for sessions started since midnight (USD). */
  costToday: number;
  /** Number of runs whose status is in ACTIVE_STATUSES. */
  activeRunsCount: number;
  /** Errored sessions + failed runs in the last 24 hours. */
  failures24h: number;
  /** Distinct project count with at least one completed calibrate run. */
  calibratedProjects: number;
  /** ISO timestamp of the most recent completed calibrate, or null. */
  freshestCalibrateAge: string | null;
}

const ZERO_STATS: HubStats = {
  sessionsToday: 0,
  hasLiveSessions: false,
  liveSessionsCount: 0,
  costToday: 0,
  activeRunsCount: 0,
  failures24h: 0,
  calibratedProjects: 0,
  freshestCalibrateAge: null,
};

// ─── Query ────────────────────────────────────────────────────────────────────

/**
 * Get compact Hub-level stats via four parallel queries.
 *
 * Queries:
 *  1. sessions_today — COUNT + live EXISTS from sessions_v1.
 *  2. cost_today     — SUM(claude_code.cost.usage) from metrics (native-first,
 *                      same source as the sessions card cost column).
 *  3. active_runs    — COUNT with ACTIVE_STATUSES filter.
 *  4. calibrate      — COUNT DISTINCT project + MAX ended_at.
 *
 * Error-resilient: returns ZERO_STATS on any DB failure.
 */
export async function getHubStats(): Promise<HubStats> {
  const db = getDb();

  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  const todayIso = todayMidnight.toISOString();

  try {
    const activeStatusList = [...ACTIVE_STATUSES];

    const settled = await Promise.allSettled([
      // (1) Session count today + live count — from sessions_v1
      db.execute<{
        sessions_today: string;
        has_live: boolean | string;
        live_sessions: string;
      }>(sql`
        SELECT
          COUNT(*) FILTER (WHERE started_at::timestamptz >= ${todayIso}::timestamptz) AS sessions_today,
          EXISTS (SELECT 1 FROM sessions_v1 WHERE ended_at IS NULL)  AS has_live,
          COUNT(*) FILTER (WHERE ended_at IS NULL)                   AS live_sessions
        FROM sessions_v1
      `),

      // (2) Native-first cost today — from metrics table (claude_code.cost.usage).
      //     Matches what the sessions card shows for each session row.
      db.execute<{ cost_today: string }>(sql`
        SELECT GREATEST(
          COALESCE((SELECT SUM(value_double) FROM metrics
            WHERE metric_name = 'claude_code.cost.usage'
              AND ingested_at >= ${todayIso}::timestamp), 0),
          COALESCE((SELECT SUM(cost_usd) FROM traces
            WHERE started_at >= ${todayIso}::timestamp), 0)
        )::text AS cost_today
      `),

      // (3) Active run count
      db.execute<{ cnt: string }>(sql`
        SELECT COUNT(*) AS cnt
        FROM runs
        WHERE status IN (${sql.join(
          activeStatusList.map((s) => sql`${s}`),
          sql`, `,
        )})
      `),

      // (4) Calibrated projects + freshest calibrate timestamp
      db.execute<{
        calibrated_projects: string;
        freshest_ended_at: string | null;
      }>(sql`
        SELECT
          COUNT(DISTINCT project_id)      AS calibrated_projects,
          MAX(ended_at)::text             AS freshest_ended_at
        FROM runs
        WHERE options->>'kind' = 'cloud-calibrate'
          AND status = 'completed'
          AND project_id IS NOT NULL
      `),

      // (5) Failures in the last 24h — errored sessions + failed runs
      db.execute<{ failures: string }>(sql`
        SELECT
          (SELECT COUNT(*) FROM sessions_v1
            WHERE status = 'errored'
              AND started_at::timestamptz >= now() - interval '24 hours')
        + (SELECT COUNT(*) FROM runs
            WHERE status = 'failed'
              AND COALESCE(ended_at, created_at)::timestamptz >= now() - interval '24 hours')
          AS failures
      `),
    ]);

    // Per-stat resilience: one failing aggregate must not zero the others.
    const val = <T,>(r: PromiseSettledResult<T[]>): T | undefined =>
      r.status === "fulfilled" ? r.value[0] : undefined;
    if (settled.some((r) => r.status === "rejected")) {
      const reasons = settled
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => String(r.reason))
        .join("; ");
      console.warn(`[hub-stats] partial failure: ${reasons}`);
    }
    const ss = val(settled[0]!) as { sessions_today: string; has_live: boolean | string; live_sessions: string } | undefined;
    const cr = val(settled[1]!) as { cost_today: string } | undefined;
    const ar = val(settled[2]!) as { cnt: string } | undefined;
    const cs = val(settled[3]!) as { calibrated_projects: string; freshest_ended_at: string | null } | undefined;
    const fl = val(settled[4]!) as { failures: string } | undefined;

    return {
      sessionsToday: Number(ss?.sessions_today ?? 0),
      // postgres-js returns booleans natively; guard against string 'true'/'false'
      hasLiveSessions: ss?.has_live === true || ss?.has_live === "true",
      liveSessionsCount: Number(ss?.live_sessions ?? 0),
      // Native-first cost from metrics (claude_code.cost.usage) — same source as sessions card.
      costToday: Number(cr?.cost_today ?? 0),
      activeRunsCount: Number(ar?.cnt ?? 0),
      failures24h: Number(fl?.failures ?? 0),
      calibratedProjects: Number(cs?.calibrated_projects ?? 0),
      freshestCalibrateAge: utcIso(cs?.freshest_ended_at) ?? null,
    };
  } catch {
    // Non-fatal: Hub renders with zeros rather than 500-ing.
    return ZERO_STATS;
  }
}
