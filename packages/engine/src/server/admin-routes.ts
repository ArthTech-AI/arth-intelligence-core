/**
 * Admin / query REST API routes.
 *
 *   GET  /api/health   readiness: DB reachable + schema applied (503 + reason if not)
 *   GET  /health       liveness only: the process is up (never touches the DB)
 *   GET  /api/traces
 *   GET  /api/traces/:traceId
 *   GET  /api/traces/:traceId/spans
 *   GET  /api/traces/:traceId/cost
 *   GET  /api/sessions-traces-tree
 *   GET  /api/projects
 *   GET  /api/sessions
 *   GET  /api/sessions/:sessionId
 *   GET  /api/sessions/:sessionId/segments/:idx
 */

import type { Hono } from "hono";
import { eq, desc, sql, and, is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "../state/schema.js";
import { traces, spans, sessionSegments, metrics } from "../state/schema.js";
import type { SessionSegmentRow } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { getDb, serializeBigInt } from "./utils.js";

// ─── Readiness ──────────────────────────────────────────────────────────────────
// The container entrypoint runs `drizzle-kit push` and CONTINUES on failure, so a
// running engine does not prove the schema exists. Readiness therefore checks, in
// one query, that the DB answers and that every column the code expects is there.

/** Well under the Docker HEALTHCHECK --timeout (3s) so a hung DB reads as a 503, not a probe timeout. */
export const READINESS_TIMEOUT_MS = 2000;

/** Every `schema.column` the engine's Drizzle schema declares (the state `drizzle-kit push` should produce). */
function expectedColumns(): string[] {
  const out: string[] = [];
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const cfg = getTableConfig(value);
    const tableSchema = cfg.schema ?? "public";
    for (const col of cfg.columns) out.push(`${tableSchema}.${cfg.name}.${col.name}`);
  }
  return out;
}

export type Readiness = { ok: true } | { ok: false; reason: "database_unreachable" | "schema_not_migrated"; detail: string };

export async function checkReadiness(db: EngineDb, timeoutMs = READINESS_TIMEOUT_MS): Promise<Readiness> {
  const expected = expectedColumns();
  const schemas = [...new Set(expected.map((c) => c.split(".")[0]!))];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rows: Array<{ col: string }>;
  try {
    const query = db.execute<{ col: string }>(
      sql`SELECT table_schema || '.' || table_name || '.' || column_name AS col
            FROM information_schema.columns
           WHERE table_schema IN (${sql.join(schemas.map((s) => sql`${s}`), sql`, `)})`,
    );
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs);
    });
    rows = [...(await Promise.race([query, timeout]))];
  } catch (err) {
    // A refused dual-stack connect is an AggregateError with an empty message; fall back to its code.
    const e = err as { message?: string; code?: string };
    return { ok: false, reason: "database_unreachable", detail: e.message || e.code || String(err) };
  } finally {
    clearTimeout(timer);
  }
  const present = new Set(rows.map((r) => r.col));
  const missing = expected.filter((c) => !present.has(c));
  if (missing.length > 0) {
    const shown = missing.slice(0, 5).join(", ");
    return {
      ok: false,
      reason: "schema_not_migrated",
      detail: `${missing.length} expected column(s) missing (e.g. ${shown}); run drizzle-kit push / check the migration log`,
    };
  }
  return { ok: true };
}

/**
 * /api/health = readiness (DB + schema), /health = liveness (process up).
 * `db` is injectable for tests; production uses the shared pool.
 */
export function registerHealthRoutes(app: Hono, db: () => EngineDb = getDb): void {
  app.get("/api/health", async (c) => {
    let r: Readiness;
    try {
      r = await checkReadiness(db());
    } catch (err) {
      r = { ok: false, reason: "database_unreachable", detail: String(err) };
    }
    if (r.ok) return c.json({ ok: true });
    // The route is unauthenticated: the reason code goes to the caller, the detail
    // (host, port, column names) only to the server log.
    console.error(`[api/health] not ready: ${r.reason}: ${r.detail}`);
    return c.json({ ok: false, reason: r.reason }, 503);
  });
  app.get("/health", (c) => c.json({ ok: true }));
}

export function registerAdminRoutes(app: Hono): void {
  // ─── Health ───────────────────────────────────────────────────────────────────

  registerHealthRoutes(app);

  // ─── Traces query API ─────────────────────────────────────────────────────────

  app.get("/api/traces", async (c) => {
    const projectFilter = c.req.query("project");
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const offset = Number(c.req.query("offset") ?? 0);

    try {
      const db = getDb();
      const query = db
        .select()
        .from(traces)
        .orderBy(desc(traces.startedAt))
        .limit(limit)
        .offset(offset);

      if (projectFilter) {
        const rows = await db
          .select()
          .from(traces)
          .where(eq(traces.projectId, projectFilter))
          .orderBy(desc(traces.startedAt))
          .limit(limit)
          .offset(offset);
        return c.json(serializeBigInt(rows));
      }

      const rows = await query;
      return c.json(serializeBigInt(rows));
    } catch (err) {
      console.error("[api/traces] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  app.get("/api/traces/:traceId", async (c) => {
    const { traceId } = c.req.param();
    try {
      const db = getDb();
      const [row] = await db.select().from(traces).where(eq(traces.traceId, traceId));
      if (!row) return c.json({ error: "Not found" }, 404);
      return c.json(serializeBigInt(row));
    } catch (err) {
      console.error("[api/traces/:id] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  app.get("/api/traces/:traceId/spans", async (c) => {
    const { traceId } = c.req.param();
    try {
      const db = getDb();
      const rows = await db
        .select()
        .from(spans)
        .where(eq(spans.traceId, traceId))
        .orderBy(spans.startNs);
      return c.json(serializeBigInt(rows));
    } catch (err) {
      console.error("[api/traces/:id/spans] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  // ─── Trace cost endpoint ──────────────────────────────────────────────────────

  /**
   * GET /api/traces/:traceId/cost
   *
   * Returns cost information for a trace sourced from the metrics table.
   * Returns a zero-shape (NOT 404) when no correlated metrics exist.
   *
   * Frontend contract (TraceCost interface):
   *   traceId:           string
   *   costUsd:           number | null
   *   costSource:        'native_exact' | 'expected_but_missing' | 'not_configured' | null
   *   model:             string | null
   *   inputTokens:       string | null   (bigint serialized as string)
   *   outputTokens:      string | null
   *   cacheReadTokens:   string | null
   *   cacheWriteTokens:  string | null
   *   perModel:          Array<{ model: string, costUsd: number, datapointCount: number }>
   *   datapoints:        Array<{ timeUnixNano: string, valueDouble: number, model: string | null }>
   */
  app.get("/api/traces/:traceId/cost", async (c) => {
    const { traceId } = c.req.param();

    const zeroCost = {
      traceId,
      costUsd: null,
      costSource: null,
      model: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      perModel: [] as Array<{ model: string; costUsd: number; datapointCount: number }>,
      datapoints: [] as Array<{ timeUnixNano: string; valueDouble: number; model: string | null }>,
    };

    try {
      const db = getDb();

      // Read trace row for costUsd, costSource, model, and token fields
      const [traceRow] = await db
        .select({
          costUsd: traces.costUsd,
          costSource: traces.costSource,
          model: traces.model,
          inputTokens: traces.inputTokens,
          outputTokens: traces.outputTokens,
          cacheReadTokens: traces.cacheReadTokens,
          cacheWriteTokens: traces.cacheWriteTokens,
        })
        .from(traces)
        .where(eq(traces.traceId, traceId))
        .limit(1);

      // If no trace row exists at all, return zero-shape (not 404)
      if (!traceRow) {
        return c.json(zeroCost);
      }

      // Per-model aggregation from raw metrics rows
      const perModelRows = await db.execute<{ model: string | null; cost_usd: number; cnt: number }>(sql`
        SELECT
          model,
          SUM(value_double)::double precision AS cost_usd,
          COUNT(*)::int                        AS cnt
        FROM metrics
        WHERE trace_id_attr = ${traceId}
          AND metric_name   = 'claude_code.cost.usage'
        GROUP BY model
      `);

      const perModel = (perModelRows as Array<{ model: string | null; cost_usd: number; cnt: string | number }>)
        .filter((r) => r.model !== null)
        .map((r) => ({
          model: r.model as string,
          costUsd: Number(r.cost_usd),
          datapointCount: Number(r.cnt),
        }));

      // Raw data points for the trace (for sparklines / debug)
      const dpRows = await db.execute<{
        time_unix_nano: string;
        value_double: number | null;
        model: string | null;
      }>(sql`
        SELECT
          time_unix_nano::text AS time_unix_nano,
          value_double,
          model
        FROM metrics
        WHERE trace_id_attr = ${traceId}
          AND metric_name   = 'claude_code.cost.usage'
        ORDER BY time_unix_nano ASC
      `);

      const datapoints = (dpRows as Array<{ time_unix_nano: string; value_double: number | null; model: string | null }>)
        .filter((r) => r.value_double !== null)
        .map((r) => ({
          timeUnixNano: r.time_unix_nano,
          valueDouble: Number(r.value_double),
          model: r.model,
        }));

      return c.json(
        serializeBigInt({
          traceId,
          costUsd: traceRow.costUsd ?? null,
          costSource: traceRow.costSource ?? null,
          model: traceRow.model ?? null,
          inputTokens: traceRow.inputTokens ?? null,
          outputTokens: traceRow.outputTokens ?? null,
          cacheReadTokens: traceRow.cacheReadTokens ?? null,
          cacheWriteTokens: traceRow.cacheWriteTokens ?? null,
          perModel,
          datapoints,
        }),
      );
    } catch (err) {
      console.error("[api/traces/:id/cost] query failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  // ─── Sessions-traces-tree endpoint ───────────────────────────────────────────

  /**
   * GET /api/sessions-traces-tree?project=&limit=&offset=
   *
   * Returns sessions grouped with their segments and constituent traces in a
   * parent→child shape.
   *
   * Response: { sessions: SessionWithSegmentsAndTraces[] }
   *
   * Each session has:
   *   sessionId, projectId, startedAt, endedAt (null if any open segment),
   *   totalSegments, totalTraces, totalSpans, totalCostUsd, totalDurationMs,
   *   segments[] — ordered by segmentIdx ASC, each with:
   *     segmentIdx, startedAt, endedAt, boundaryReason, spanCount, durationMs,
   *     costUsd, dominantSkill, segmentationSource, manualOverride,
   *     traceIds[] (from traceIdsCsv), traces[] (summary rows for each traceId)
   *
   * Default limit=50, max=200.
   */
  app.get("/api/sessions-traces-tree", async (c) => {
    const projectFilter = c.req.query("project");
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const offset = Number(c.req.query("offset") ?? 0);

    try {
      const db = getDb();

      // Step 1: fetch all segments (optionally filtered by project)
      const baseWhere = projectFilter
        ? sql`project_id = ${projectFilter}`
        : sql`1=1`;

      const segRows = await db.execute<{
        id: string;
        session_id: string;
        project_id: string | null;
        segment_idx: number;
        started_at: string;
        ended_at: string | null;
        boundary_reason: string;
        span_count: number;
        trace_ids_csv: string | null;
        cost_usd: number | null;
        duration_ms: number | null;
        dominant_skill: string | null;
        manual_override: number;
        segmentation_source: string;
      }>(sql`
        SELECT
          id,
          session_id,
          project_id,
          segment_idx,
          started_at,
          ended_at,
          boundary_reason,
          span_count,
          trace_ids_csv,
          cost_usd,
          duration_ms,
          dominant_skill,
          manual_override,
          segmentation_source
        FROM session_segments
        WHERE ${baseWhere}
        ORDER BY session_id, segment_idx ASC
      `);

      if (segRows.length === 0) {
        return c.json({ sessions: [] });
      }

      // Step 2: collect all unique trace_ids from every segment's trace_ids_csv
      const uniqueTraceIds = new Set<string>();
      for (const seg of segRows) {
        if (seg.trace_ids_csv) {
          for (const tid of seg.trace_ids_csv.split(",").map((s) => s.trim()).filter(Boolean)) {
            uniqueTraceIds.add(tid);
          }
        }
      }

      // Step 3: bulk-fetch trace summary rows for all referenced traces
      const traceMap = new Map<string, {
        traceId: string;
        tool: string | null;
        skillName: string | null;
        outcome: string | null;
        durationMs: number | null;
        spanCount: number | null;
        costUsd: number | null;
        startedAt: string | null;
        endedAt: string | null;
      }>();

      if (uniqueTraceIds.size > 0) {
        const traceIdList = [...uniqueTraceIds];
        const traceRows = await db.execute<{
          trace_id: string;
          tool: string | null;
          skill_name: string | null;
          outcome: string | null;
          duration_ms: number | null;
          span_count: number | null;
          cost_usd: number | null;
          started_at: string | null;
          ended_at: string | null;
        }>(sql`
          SELECT
            trace_id,
            tool,
            skill_name,
            outcome,
            duration_ms,
            span_count,
            cost_usd,
            started_at,
            ended_at
          FROM traces
          WHERE trace_id IN (${sql.join(traceIdList.map((id) => sql`${id}`), sql`, `)})
        `);

        for (const row of traceRows) {
          traceMap.set(row.trace_id, {
            traceId: row.trace_id,
            tool: row.tool,
            skillName: row.skill_name,
            outcome: row.outcome,
            durationMs: row.duration_ms,
            spanCount: row.span_count,
            costUsd: row.cost_usd,
            startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
            endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
          });
        }
      }

      // Step 4: group segments by sessionId
      type SegRow = typeof segRows[number];
      const bySession = new Map<string, SegRow[]>();
      for (const seg of segRows) {
        const arr = bySession.get(seg.session_id) ?? [];
        arr.push(seg);
        bySession.set(seg.session_id, arr);
      }

      // Step 5: build the tree
      const sessions: Array<{
        sessionId: string;
        projectId: string | null;
        startedAt: string;
        endedAt: string | null;
        totalSegments: number;
        totalTraces: number;
        totalSpans: number;
        totalCostUsd: number | null;
        totalDurationMs: number;
        segments: unknown[];
        _latestActivity: number;
      }> = [];

      for (const [sessionId, segs] of bySession) {
        // segs already ordered by segment_idx ASC from the SQL query

        const segmentList = segs.map((seg) => {
          const traceIds = seg.trace_ids_csv
            ? seg.trace_ids_csv.split(",").map((s) => s.trim()).filter(Boolean)
            : [];

          const traceList = traceIds.flatMap((tid) => {
            const t = traceMap.get(tid);
            if (!t) return [];
            return [t];
          });

          return {
            segmentIdx: Number(seg.segment_idx),
            startedAt: new Date(seg.started_at).toISOString(),
            endedAt: seg.ended_at ? new Date(seg.ended_at).toISOString() : null,
            boundaryReason: seg.boundary_reason,
            spanCount: Number(seg.span_count),
            durationMs: seg.duration_ms !== null ? Number(seg.duration_ms) : null,
            costUsd: seg.cost_usd !== null ? Number(seg.cost_usd) : null,
            dominantSkill: seg.dominant_skill,
            segmentationSource: seg.segmentation_source ?? "live",
            manualOverride: seg.manual_override === 1 || seg.manual_override as unknown === true,
            traceIds,
            traces: traceList,
          };
        });

        const hasOpenSegment = segmentList.some((s) => s.endedAt === null);
        const startedAt = segmentList[0].startedAt;

        const endedAt = hasOpenSegment
          ? null
          : segmentList.reduce(
              (latest, s) => (s.endedAt && s.endedAt > latest ? s.endedAt : latest),
              segmentList[0].endedAt ?? segmentList[0].startedAt,
            );

        const allSessionTraceIds = segmentList.flatMap((s) => s.traceIds);
        const totalTraces = new Set(allSessionTraceIds).size;
        const totalSpans = segmentList.reduce((sum, s) => sum + s.spanCount, 0);
        const hasCostData = segmentList.some((s) => s.costUsd !== null);
        const totalCostUsd = hasCostData
          ? segmentList.reduce((sum, s) => sum + (s.costUsd ?? 0), 0)
          : null;
        const totalDurationMs = segmentList.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);

        const latestActivity = hasOpenSegment
          ? Date.now()
          : endedAt ? new Date(endedAt).getTime() : new Date(startedAt).getTime();

        sessions.push({
          sessionId,
          projectId: segs[0].project_id ?? null,
          startedAt,
          endedAt,
          totalSegments: segmentList.length,
          totalTraces,
          totalSpans,
          totalCostUsd,
          totalDurationMs,
          segments: segmentList,
          _latestActivity: latestActivity,
        });
      }

      // Step 6: sort by latest activity DESC, paginate, strip internal field
      sessions.sort((a, b) => b._latestActivity - a._latestActivity);
      const page = sessions.slice(offset, offset + limit);
      const result = page.map(({ _latestActivity: _omit, ...rest }) => rest);

      return c.json({ sessions: result });
    } catch (err) {
      console.error("[api/sessions-traces-tree] query failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  // ─── Projects API ─────────────────────────────────────────────────────────────

  app.get("/api/projects", async (c) => {
    try {
      const db = getDb();
      // Return distinct (project_id, tool) combos with latest trace timestamp + count
      const rows = await db
        .select({
          projectId: traces.projectId,
          tool: traces.tool,
          latestTrace: sql<string>`max(${traces.startedAt})`,
          traceCount: sql<number>`count(*)`,
        })
        .from(traces)
        .groupBy(traces.projectId, traces.tool)
        .orderBy(sql`max(${traces.startedAt}) desc nulls last`);
      return c.json(rows);
    } catch (err) {
      console.error("[api/projects] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  // ─── Sessions query API ───────────────────────────────────────────────────────

  /**
   * GET /api/sessions?project=&limit=&offset=
   * Returns session summaries: sessionId, projectId, segmentCount, latestSegmentEndedAt,
   * latestSegmentLive (true if any segment has endedAt IS NULL).
   * Default limit=50, max=200 (matches /api/traces pagination).
   */
  app.get("/api/sessions", async (c) => {
    const projectFilter = c.req.query("project");
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const offset = Number(c.req.query("offset") ?? 0);

    try {
      const db = getDb();

      const baseWhere = projectFilter
        ? sql`project_id = ${projectFilter}`
        : sql`1=1`;

      const rows = await db.execute(sql`
        SELECT
          session_id,
          project_id,
          COUNT(*) AS segment_count,
          MAX(ended_at) AS latest_segment_ended_at,
          BOOL_OR(ended_at IS NULL) AS latest_segment_live
        FROM session_segments
        WHERE ${baseWhere}
        GROUP BY session_id, project_id
        ORDER BY MAX(started_at) DESC
        LIMIT ${limit} OFFSET ${offset}
      `);

      return c.json(serializeBigInt(rows));
    } catch (err) {
      console.error("[api/sessions] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  /**
   * GET /api/sessions/:sessionId
   * Returns the session header + all segments ordered by segmentIdx.
   */
  app.get("/api/sessions/:sessionId", async (c) => {
    const { sessionId } = c.req.param();
    try {
      const db = getDb();
      const segRows = await db
        .select()
        .from(sessionSegments)
        .where(eq(sessionSegments.sessionId, sessionId))
        .orderBy(sessionSegments.segmentIdx);

      if (segRows.length === 0) return c.json({ error: "Not found" }, 404);

      return c.json(
        serializeBigInt({
          sessionId,
          projectId: segRows[0].projectId ?? null,
          segments: segRows as SessionSegmentRow[],
        }),
      );
    } catch (err) {
      console.error("[api/sessions/:id] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });

  /**
   * GET /api/sessions/:sessionId/segments/:idx
   * Returns the segment row + spans whose traceId is in the segment's traceIdsCsv.
   * Uses the spans.trace_id index for performance.
   */
  app.get("/api/sessions/:sessionId/segments/:idx", async (c) => {
    const { sessionId, idx } = c.req.param();
    const segmentIdx = Number(idx);

    if (Number.isNaN(segmentIdx)) {
      return c.json({ error: "Invalid segment index" }, 400);
    }

    try {
      const db = getDb();
      const [segRow] = await db
        .select()
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sessionId),
            eq(sessionSegments.segmentIdx, segmentIdx),
          ),
        );

      if (!segRow) return c.json({ error: "Not found" }, 404);

      // Resolve spans via traceIdsCsv IN-clause
      const traceIds = segRow.traceIdsCsv
        ? segRow.traceIdsCsv.split(",").filter((id) => id.trim() !== "")
        : [];

      let spanRows: typeof spans.$inferSelect[] = [];
      if (traceIds.length > 0) {
        // Build IN-clause using indexed spans.trace_id column
        spanRows = await db
          .select()
          .from(spans)
          .where(sql`${spans.traceId} IN ${sql`(${sql.join(traceIds.map((id) => sql`${id}`), sql`, `)})`}`)
          .orderBy(spans.startNs);
      }

      return c.json(
        serializeBigInt({
          segment: segRow as SessionSegmentRow,
          spans: spanRows,
        }),
      );
    } catch (err) {
      console.error("[api/sessions/:id/segments/:idx] query failed:", String(err));
      return c.json({ error: "Query failed" }, 500);
    }
  });
}
