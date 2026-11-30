/**
 * queries-activity.ts — recent activity feed for the Hub command-center.
 *
 * Single UNION ALL query across sessions_v1, runs, and run_phases. Returns
 * the 8 most recent events ordered by timestamp, newest-first.
 *
 * Resilient: returns [] on any DB error so the Hub page never 500s.
 */

import "server-only";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { utcIso } from "@/lib/db-time";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ActivityKind =
  | "session_started"
  | "session_ended"
  | "run_created"
  | "run_phase_done"
  | "calibrate_done";

export interface ActivityEvent {
  id: string;
  kind: ActivityKind;
  text: string;
  href: string;
  ts: string;
}

// ─── Raw DB row shape ─────────────────────────────────────────────────────────

interface ActivityRow extends Record<string, unknown> {
  event_id: string;
  kind: string;
  ref_id: string;
  run_id: string | null;
  ts_iso: string | null;
  label: string;
}

// ─── Query ────────────────────────────────────────────────────────────────────

/**
 * Get the 8 most recent activity events across sessions, runs, and run phases.
 *
 * Uses a UNION ALL to merge all three tables in one round-trip, then orders
 * by timestamp descending and takes the top 8. All timestamps are cast to
 * TIMESTAMPTZ for consistent ordering across text and timestamp columns.
 *
 * Error-resilient: returns [] if any DB error occurs.
 */
export async function getRecentActivity(): Promise<ActivityEvent[]> {
  const db = getDb();

  try {
    const rows = await db.execute<ActivityRow>(sql`
      SELECT event_id, kind, ref_id, run_id, ts::text AS ts_iso, label
      FROM (
        -- Session start events — join projects to get a human-readable label.
        -- Format: "{project_name} · #{short_id}" or "#short_id" when no project.
        SELECT
          sv.id                         AS event_id,
          'session_started'             AS kind,
          sv.id                         AS ref_id,
          NULL::text                    AS run_id,
          sv.started_at::timestamptz    AS ts,
          COALESCE(p.name, 'session') || ' · #' || LEFT(sv.id, 8) AS label
        FROM sessions_v1 sv
        LEFT JOIN projects p ON p.id = sv.project_id
        WHERE sv.started_at IS NOT NULL

        UNION ALL

        -- Session end events
        SELECT
          sv.id || '_end'               AS event_id,
          'session_ended'               AS kind,
          sv.id                         AS ref_id,
          NULL::text                    AS run_id,
          sv.ended_at::timestamptz      AS ts,
          COALESCE(p.name, 'session') || ' · #' || LEFT(sv.id, 8) AS label
        FROM sessions_v1 sv
        LEFT JOIN projects p ON p.id = sv.project_id
        WHERE sv.ended_at IS NOT NULL

        UNION ALL

        -- Run created / calibrate completed events
        SELECT
          r.id                          AS event_id,
          CASE
            WHEN r.options->>'kind' = 'cloud-calibrate' THEN 'calibrate_done'
            ELSE 'run_created'
          END                           AS kind,
          r.id                          AS ref_id,
          r.id                          AS run_id,
          r.created_at AT TIME ZONE 'UTC' AS ts,
          COALESCE(NULLIF(TRIM(r.goal), ''), 'Run') AS label
        FROM runs r

        UNION ALL

        -- Run phase completed events
        SELECT
          rp.id                         AS event_id,
          'run_phase_done'              AS kind,
          rp.run_id                     AS ref_id,
          rp.run_id                     AS run_id,
          rp.ended_at AT TIME ZONE 'UTC' AS ts,
          rp.phase || ' phase done'     AS label
        FROM run_phases rp
        WHERE rp.status = 'completed'
          AND rp.ended_at IS NOT NULL
      ) sub
      ORDER BY ts DESC NULLS LAST
      LIMIT 8
    `);

    return rows.map((r): ActivityEvent => {
      const kind = r.kind as ActivityKind;

      // Build href: sessions → /sessions/{id}, runs/phases → /runs/{id}
      const href =
        kind === "session_started" || kind === "session_ended"
          ? `/sessions/${encodeURIComponent(r.ref_id)}`
          : `/runs/${encodeURIComponent(r.run_id ?? r.ref_id)}`;

      return {
        id: r.event_id,
        kind,
        text: r.label,
        href,
        ts: utcIso(r.ts_iso) ?? new Date(0).toISOString(),
      };
    });
  } catch {
    // Non-fatal: Hub degrades gracefully if the DB is unavailable.
    return [];
  }
}
