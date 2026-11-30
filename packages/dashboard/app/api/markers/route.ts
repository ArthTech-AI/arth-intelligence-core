/**
 * GET /api/markers
 *
 * Returns distinct arth.marker.label values across all spans, with counts.
 * Used by the export popover to populate the marker filter dropdown.
 * Empty result returns [] (never 500).
 */

import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export interface MarkerSummary {
  label: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

export async function GET() {
  const db = getDb();
  try {
    const rows = await db.execute<{
      label: string;
      count: number;
      first_seen: Date | string | null;
      last_seen: Date | string | null;
    }>(sql`
      SELECT
        attributes->>'arth.marker.label' AS label,
        COUNT(*)::int                    AS count,
        MIN(
          to_timestamp((start_ns / 1000000000.0)::double precision)
        )                                AS first_seen,
        MAX(
          to_timestamp((start_ns / 1000000000.0)::double precision)
        )                                AS last_seen
      FROM spans
      WHERE attributes ? 'arth.marker.label'
      GROUP BY attributes->>'arth.marker.label'
      ORDER BY last_seen DESC
      LIMIT 200
    `);

    const out: MarkerSummary[] = Array.from(rows).map((r) => ({
      label: String(r.label ?? ""),
      count: Number(r.count ?? 0),
      firstSeen: r.first_seen instanceof Date
        ? r.first_seen.toISOString()
        : String(r.first_seen ?? ""),
      lastSeen: r.last_seen instanceof Date
        ? r.last_seen.toISOString()
        : String(r.last_seen ?? ""),
    }));
    return NextResponse.json(out);
  } catch {
    return NextResponse.json([]);
  }
}
