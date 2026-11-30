/**
 * POST /api/experiments/tag
 *   body { sessionId: string, label: string }
 *   → { ok: true, label, tracesUpdated, metricsUpdated }
 *
 * Retroactively labels an already-ingested session — the no-CLI path. Writes
 * `arth.experiment=<label>` onto every trace AND metric row for the session, so
 * the label appears in /experiments (which UNIONs both sources). Idempotent:
 * re-tagging just overwrites the label.
 *
 * Label is sanitized to match `arth tag` (spaces→dash, strip non [A-Za-z0-9_-]).
 * Empty body, blank label, or empty-after-sanitize → 400.
 *
 * Auth: Bearer ARTH_ADMIN_TOKEN or an arth_role=admin JWT when configured;
 * open in local-dev (neither set). See lib/admin-auth.ts (#233 Phase 4).
 */

import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { checkAdminAuth } from "@/lib/admin-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** Match the CLI's sanitize: spaces→dash, strip anything not [A-Za-z0-9_-]. */
function sanitizeLabel(raw: string): string {
  return raw.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "");
}

export async function POST(req: NextRequest) {
  if (!(await checkAdminAuth(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { sessionId?: unknown; label?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const rawLabel = typeof body.label === "string" ? body.label.trim() : "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  if (!rawLabel) {
    return NextResponse.json({ error: "label is required" }, { status: 400 });
  }
  const label = sanitizeLabel(rawLabel);
  if (!label) {
    return NextResponse.json(
      { error: "label is empty after sanitization (use letters, digits, -, _)" },
      { status: 400 },
    );
  }

  try {
    const db = getDb();

    // Both UPDATEs run in ONE transaction — if the metrics write fails, the
    // traces write is rolled back so label coverage is never partial.
    const { tracesUpdated, metricsUpdated } = await db.transaction(async (tx) => {
      // traces.attributes may be null → COALESCE to an empty object first.
      const traceRes = await tx.execute(sql`
        UPDATE traces
        SET attributes = jsonb_set(COALESCE(attributes, '{}'::jsonb), '{arth.experiment}', to_jsonb(${label}::text), true)
        WHERE session_id = ${sessionId}
      `);
      // metrics rows are keyed by session_id_attr; attributes is NOT NULL.
      const metricRes = await tx.execute(sql`
        UPDATE metrics
        SET attributes = jsonb_set(attributes, '{arth.experiment}', to_jsonb(${label}::text), true)
        WHERE session_id_attr = ${sessionId}
      `);

      return {
        tracesUpdated: (traceRes as unknown as { count?: number }).count ?? 0,
        metricsUpdated: (metricRes as unknown as { count?: number }).count ?? 0,
      };
    });

    if (tracesUpdated === 0 && metricsUpdated === 0) {
      return NextResponse.json(
        { error: "No traces or metrics found for that session" },
        { status: 404 },
      );
    }

    return NextResponse.json({ ok: true, label, tracesUpdated, metricsUpdated });
  } catch {
    return NextResponse.json({ error: "Failed to tag session" }, { status: 500 });
  }
}
