/**
 * backfill-segments.ts — Offline segment backfill for historical sessions.
 *
 * Per-session advisory lock ensures no race with live OTLP ingest.
 * Skips manual_override=1 rows (preserves manual edits).
 * Tags new rows with segmentation_source='backfill'.
 *
 * Usage (CLI): arth segments:backfill [--session <id>] [--limit <n>] [--dry-run]
 * Usage (reset endpoint): backfillSession(db, sessionId)
 */

import { eq, sql, and } from "drizzle-orm";
import { traces, spans, sessionSegments } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import type { SpanRow, SessionSegmentRow } from "../state/schema.js";
import { applySegmenterToBatch } from "../intelligence/segmenter.js";
import type { SegmenterDeps, SegmentRow } from "../intelligence/segmenter.js";
import type { NormalizeResult } from "../ingestion/otlp-normalize.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BackfillOptions {
  /** Only backfill these specific session IDs */
  sessionIds?: string[];
  /** Maximum number of sessions to process */
  limit?: number;
  /** Print what would be done without writing */
  dryRun?: boolean;
}

export interface BackfillResult {
  sessionsProcessed: number;
  segmentsCreated: number;
  sessionsSkipped: number;
  errors: string[];
}

// ─── Per-session reset + backfill ────────────────────────────────────────────

/**
 * Delete ALL segments for a session (including manual overrides) then
 * run backfill to rebuild auto-detected boundaries.
 *
 * Used by POST /api/sessions/:id/segments/reset.
 * Returns the number of segments created.
 */
export async function resetAndBackfillSession(
  db: EngineDb,
  sessionId: string,
): Promise<number> {
  await db.transaction(async (tx) => {
    // Advisory lock (same as backfillSession)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sessionId})::bigint)`);
    // Delete ALL segments — including manual ones
    await tx
      .delete(sessionSegments)
      .where(eq(sessionSegments.sessionId, sessionId));
  });

  // Now run a fresh backfill (no manual rows remain, so it will create everything from scratch)
  return backfillSession(db, sessionId);
}

// ─── Per-session backfill ─────────────────────────────────────────────────────

/**
 * Backfill segments for a single session.
 *
 * Acquires a per-session advisory lock inside a transaction so live ingest
 * waits rather than racing. Deletes non-manual segments, then replays spans
 * through the segmenter.
 *
 * Returns the number of segments created.
 */
export async function backfillSession(
  db: EngineDb,
  sessionId: string,
  dryRun = false,
): Promise<number> {
  if (dryRun) {
    // Count distinct traces to estimate segments (for reporting only)
    const [countRow] = await db
      .select({ cnt: sql<number>`count(distinct ${traces.traceId})` })
      .from(traces)
      .where(eq(traces.sessionId, sessionId));
    return Number(countRow?.cnt ?? 0);
  }

  let segmentsCreated = 0;

  await db.transaction(async (tx) => {
    // Per-session advisory lock: hashtext returns int4, pg_advisory_xact_lock takes int8
    // Cast is safe; hash collisions are extremely rare and only cause unnecessary serialization
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sessionId})::bigint)`);

    // Delete only non-manual segments for this session
    await tx
      .delete(sessionSegments)
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.manualOverride, 0),
        ),
      );

    // Load all spans for this session ordered by startNs
    const sessionSpans = await tx
      .select({
        spanId: spans.spanId,
        traceId: spans.traceId,
        parentSpanId: spans.parentSpanId,
        name: spans.name,
        startNs: spans.startNs,
        endNs: spans.endNs,
        durationMs: spans.durationMs,
        attributes: spans.attributes,
        eventType: spans.eventType,
        agentName: spans.agentName,
        agentCostTier: spans.agentCostTier,
        taskSubject: spans.taskSubject,
        sessionId: traces.sessionId,
        projectId: traces.projectId,
      })
      .from(spans)
      .innerJoin(traces, eq(spans.traceId, traces.traceId))
      .where(eq(traces.sessionId, sessionId))
      .orderBy(spans.startNs);

    if (sessionSpans.length === 0) return;

    // Build a NormalizeResult from the loaded spans + traces
    const tracesMap = new Map<string, NormalizeResult["traces"] extends Map<string, infer V> ? V : never>();
    for (const s of sessionSpans) {
      if (!s.traceId || tracesMap.has(s.traceId)) continue;
      tracesMap.set(s.traceId, {
        traceId: s.traceId,
        sessionId: s.sessionId ?? undefined,
        projectId: s.projectId ?? undefined,
        spanCount: 0,
        attributes: {},
      });
    }

    // Count segments before backfill to compute delta
    const beforeCount = await tx
      .select({ cnt: sql<number>`count(*)` })
      .from(sessionSegments)
      .where(eq(sessionSegments.sessionId, sessionId));
    const before = Number(beforeCount[0]?.cnt ?? 0);

    // Build SegmenterDeps backed by the transaction, using 'backfill' source
    const deps = buildBackfillDeps(tx as unknown as EngineDb, sessionId);

    const partialSpans: Partial<SpanRow>[] = sessionSpans.map((s) => ({
      spanId: s.spanId,
      traceId: s.traceId ?? undefined,
      parentSpanId: s.parentSpanId ?? undefined,
      name: s.name,
      startNs: s.startNs ?? undefined,
      endNs: s.endNs ?? undefined,
      durationMs: s.durationMs ?? undefined,
      attributes: s.attributes ?? undefined,
      eventType: s.eventType ?? undefined,
      agentName: s.agentName ?? undefined,
      agentCostTier: s.agentCostTier ?? undefined,
      taskSubject: s.taskSubject ?? undefined,
    }));

    await applySegmenterToBatch(deps, {
      traces: tracesMap as NormalizeResult["traces"],
      spans: partialSpans,
    });

    const afterCount = await tx
      .select({ cnt: sql<number>`count(*)` })
      .from(sessionSegments)
      .where(eq(sessionSegments.sessionId, sessionId));
    const after = Number(afterCount[0]?.cnt ?? 0);
    segmentsCreated = after - before;
  });

  return segmentsCreated;
}

// ─── Bulk backfill ────────────────────────────────────────────────────────────

/**
 * Backfill all sessions (or a filtered subset).
 *
 * Streams distinct session_ids from the traces table.
 * Skips sessions where all segments are manual_override=1 (already fully manual).
 * Returns a BackfillResult summary.
 */
export async function backfillAll(
  db: EngineDb,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  const { sessionIds, limit, dryRun = false } = options;

  const result: BackfillResult = {
    sessionsProcessed: 0,
    segmentsCreated: 0,
    sessionsSkipped: 0,
    errors: [],
  };

  // Collect distinct session IDs from traces (null session_id rows skipped)
  let allSessionIds: string[];

  if (sessionIds && sessionIds.length > 0) {
    allSessionIds = sessionIds;
  } else {
    const rows = await db
      .selectDistinct({ sessionId: traces.sessionId })
      .from(traces)
      .where(sql`${traces.sessionId} IS NOT NULL`)
      .orderBy(traces.sessionId);

    allSessionIds = rows
      .map((r) => r.sessionId)
      .filter((s): s is string => s !== null && s !== undefined);
  }

  if (limit !== undefined && limit > 0) {
    allSessionIds = allSessionIds.slice(0, limit);
  }

  for (const sid of allSessionIds) {
    try {
      const created = await backfillSession(db, sid, dryRun);
      result.sessionsProcessed++;
      result.segmentsCreated += created;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push(`Session ${sid}: ${msg}`);
      result.sessionsSkipped++;
      console.error(`[backfill] session ${sid} failed: ${msg}`);
    }
  }

  return result;
}

// ─── SegmenterDeps for backfill ───────────────────────────────────────────────

/**
 * Build SegmenterDeps backed by a transaction, using 'backfill' as the
 * segmentation_source. Functionally identical to the live ingest deps in
 * server.ts but tags rows differently.
 */
function buildBackfillDeps(tx: EngineDb, sessionId: string): SegmenterDeps {
  return {
    async findOpenSegment(sid: string): Promise<SegmentRow | null> {
      const [row] = await tx
        .select()
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sid),
            sql`${sessionSegments.endedAt} IS NULL`,
          ),
        )
        .limit(1);
      return row ? (row as unknown as SegmentRow) : null;
    },

    async findSegmentForTrace(sid: string, traceId: string): Promise<SegmentRow | null> {
      const [row] = await tx
        .select()
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sid),
            sql`${sessionSegments.traceIdsCsv} LIKE ${"%" + traceId + "%"}`,
          ),
        )
        .limit(1);
      if (!row) return null;
      const ids = row.traceIdsCsv?.split(",") ?? [];
      return ids.includes(traceId) ? (row as unknown as SegmentRow) : null;
    },

    async openSegment(sid: string, at: Date, reason: string, projectId?: string | null): Promise<SegmentRow> {
      const now = new Date();
      const [countRow] = await tx
        .select({ cnt: sql<number>`count(*)` })
        .from(sessionSegments)
        .where(eq(sessionSegments.sessionId, sid));
      const nextIdx = Number(countRow?.cnt ?? 0);

      const [inserted] = await tx
        .insert(sessionSegments)
        .values({
          id: crypto.randomUUID(),
          sessionId: sid,
          projectId: projectId ?? null,
          segmentIdx: nextIdx,
          startedAt: at,
          endedAt: null,
          lastActivityAt: at,
          boundaryReason: reason,
          spanCount: 0,
          traceIdsCsv: null,
          costUsd: 0,
          durationMs: null,
          dominantSkill: null,
          manualOverride: 0,
          segmentationSource: "backfill",
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return inserted as unknown as SegmentRow;
    },

    async closeSegment(seg: SegmentRow, endedAt: Date, reason: string): Promise<void> {
      const durationMs = endedAt.getTime() - seg.startedAt.getTime();
      await tx
        .update(sessionSegments)
        .set({
          endedAt,
          boundaryReason: reason,
          durationMs,
          updatedAt: new Date(),
        })
        .where(eq(sessionSegments.id, seg.id));
      seg.endedAt = endedAt;
      seg.boundaryReason = reason;
    },

    async applySpan(seg: SegmentRow, span: Partial<SpanRow>): Promise<void> {
      const spanDate = span.startNs
        ? new Date(Number(span.startNs) / 1_000_000)
        : null;
      const newLastActivity =
        spanDate && spanDate > seg.lastActivityAt ? spanDate : seg.lastActivityAt;

      let newTraceIdsCsv = seg.traceIdsCsv ?? "";
      if (span.traceId) {
        const ids = newTraceIdsCsv ? newTraceIdsCsv.split(",") : [];
        if (!ids.includes(span.traceId)) {
          ids.push(span.traceId);
          newTraceIdsCsv = ids.join(",");
        }
      }

      const attrs = span.attributes ?? {};
      const spanCost = typeof attrs["cost.usd"] === "number" ? attrs["cost.usd"] : 0;
      const isOpen = seg.endedAt === null;

      const updateSet: Partial<SessionSegmentRow> = {
        spanCount: seg.spanCount + 1,
        costUsd: seg.costUsd + spanCost,
        lastActivityAt: newLastActivity,
        traceIdsCsv: newTraceIdsCsv || null,
        updatedAt: new Date(),
      };
      if (isOpen) {
        updateSet.durationMs = newLastActivity.getTime() - seg.startedAt.getTime();
      }

      await tx
        .update(sessionSegments)
        .set(updateSet)
        .where(eq(sessionSegments.id, seg.id));

      seg.spanCount++;
      seg.costUsd += spanCost;
      seg.lastActivityAt = newLastActivity;
      seg.traceIdsCsv = newTraceIdsCsv || null;
    },

    async resolveSessionId(span: Partial<SpanRow>): Promise<string | null> {
      // In backfill context, all spans are already filtered to a specific session
      // so we can return sessionId directly from the traces table.
      if (!span.traceId) return null;
      const [traceRow] = await tx
        .select({ sessionId: traces.sessionId })
        .from(traces)
        .where(eq(traces.traceId, span.traceId))
        .limit(1);
      return traceRow?.sessionId ?? null;
    },

    async manualOverlapsBoundary(sid: string, candidateAt: Date): Promise<boolean> {
      // Use ISO string for Date params in sql templates — postgres-js driver
      // cannot bind Date objects in raw sql() template expressions.
      const candidateIso = candidateAt.toISOString();
      const rows = await tx
        .select({ id: sessionSegments.id })
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sid),
            sql`${sessionSegments.manualOverride} = 1`,
            sql`${sessionSegments.startedAt} <= ${candidateIso}::timestamptz`,
            sql`(${sessionSegments.endedAt} IS NULL OR ${sessionSegments.endedAt} >= ${candidateIso}::timestamptz)`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}
