/**
 * GET /api/experiments/sessions?limit=50
 *   → Array<{ sessionId, startedAt, costUsd, projectId, label }>
 *
 * Recent sessions for the retroactive labeler (no-CLI tagging). `label` is the
 * session's current `arth.experiment` value, or null if untagged.
 */

import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export interface TaggableSession {
  sessionId: string;
  startedAt: string | null;
  costUsd: number;
  projectId: string | null;
  label: string | null;
}

export async function GET(req: Request) {
  const limitParamRaw = new URL(req.url).searchParams.get("limit");
  const parsed = limitParamRaw ? Number.parseInt(limitParamRaw, 10) : 50;
  const limit = Number.isFinite(parsed) && parsed >= 1 && parsed <= 200 ? parsed : 50;

  try {
    const db = getDb();
    const rows = await db.execute<{
      session_id: string;
      started_at: Date | string | null;
      cost_usd: number | string | null;
      project_id: string | null;
      label: string | null;
    }>(sql`
      SELECT
        session_id,
        MAX(started_at)                       AS started_at,
        SUM(COALESCE(cost_usd, 0))::float8    AS cost_usd,
        MAX(project_id)                       AS project_id,
        MAX(attributes->>'arth.experiment')   AS label
      FROM traces
      WHERE session_id IS NOT NULL
      GROUP BY session_id
      ORDER BY MAX(started_at) DESC NULLS LAST
      LIMIT ${limit}
    `);

    const out: TaggableSession[] = Array.from(rows as Iterable<{
      session_id: string;
      started_at: Date | string | null;
      cost_usd: number | string | null;
      project_id: string | null;
      label: string | null;
    }>).map((r) => ({
      sessionId: r.session_id,
      startedAt: r.started_at instanceof Date ? r.started_at.toISOString() : r.started_at,
      costUsd: typeof r.cost_usd === "string" ? Number(r.cost_usd) : (r.cost_usd ?? 0),
      projectId: r.project_id,
      label: r.label,
    }));

    return NextResponse.json(out);
  } catch {
    return NextResponse.json([]);
  }
}
