// Segmenter deps backed by a Drizzle transaction. Extracted verbatim from server.ts (tech-debt-god-objects.md US-2).

import { eq, sql, and, isNull } from "drizzle-orm";
import { sessionSegments, traces } from "../state/schema.js";
import type { SpanRow } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import type { SegmenterDeps, SegmentRow } from "../intelligence/segmenter.js";
import type { ArthEventInput } from "../api/sse-bus.js";

/**
 * Build SegmenterDeps backed by a Drizzle transaction.
 *
 * Returns `deps` (the SegmenterDeps object) and `flushDirtySegments` (a function
 * to call AFTER applySegmenterToBatch to write all deferred segment UPDATEs in
 * one pass — one UPDATE per dirty segment rather than one per span).
 *
 * The deferred applySpan pattern:
 *   - Updates in-memory SegmentRow fields immediately (so lastActivityAt and
 *     traceIdsCsv are correct for subsequent idle-gap checks within the batch).
 *   - Queues the segment ID in `dirtySegments` instead of writing to DB.
 *   - `flushDirtySegments()` issues one UPDATE per dirty segment at the end.
 *
 * This reduces DB round-trips from O(N_spans) to O(N_segments) per batch.
 */
export function buildSegmenterDeps(
  tx: EngineDb,
  pendingEvents: ArthEventInput[] = [],
): { deps: SegmenterDeps; flushDirtySegments: () => Promise<void> } {
  // Track segments that need a DB write after the batch
  const dirtySegments = new Map<string, SegmentRow>(); // segId → latest in-memory state

  const deps: SegmenterDeps = {
    async findOpenSegment(sessionId: string): Promise<SegmentRow | null> {
      // Uses partial index ssegs_session_open_idx
      const [row] = await tx
        .select()
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sessionId),
            isNull(sessionSegments.endedAt),
          ),
        )
        .limit(1);
      return row ? (row as unknown as SegmentRow) : null;
    },

    async findSegmentForTrace(sessionId: string, traceId: string): Promise<SegmentRow | null> {
      // Find a segment whose traceIdsCsv contains this traceId
      const [row] = await tx
        .select()
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sessionId),
            sql`${sessionSegments.traceIdsCsv} LIKE ${"%" + traceId + "%"}`,
          ),
        )
        .limit(1);
      if (!row) return null;
      // Verify exact match (not substring match)
      const ids = row.traceIdsCsv?.split(",") ?? [];
      return ids.includes(traceId) ? (row as unknown as SegmentRow) : null;
    },

    async openSegment(sessionId: string, at: Date, reason: string, projectId?: string | null): Promise<SegmentRow> {
      const now = new Date();
      // Red-team ATTACK-3: serialize concurrent openSegment calls per sessionId via tx-scoped advisory lock.
      // Without this, OTLP + jsonl ingest paths racing on the same session_id could compute the same nextIdx.
      // Combined with the uniqueIndex on (session_id, segment_idx), the second writer is now correctly serialized.
      // Use sql.raw with hashtextextended to avoid driver param-binding issues with sql template + tx.execute.
      await tx.execute(sql.raw(`SELECT pg_advisory_xact_lock(hashtextextended('${sessionId.replace(/'/g, "''")}', 0))`));
      // Use MAX+1 instead of COUNT — count drifts if a row gets deleted by /reset (Phase B); MAX+1 always picks
      // the next free index even if there are gaps.
      const [maxRow] = await tx
        .select({ maxIdx: sql<number | null>`max(${sessionSegments.segmentIdx})` })
        .from(sessionSegments)
        .where(eq(sessionSegments.sessionId, sessionId));
      const nextIdx = maxRow?.maxIdx == null ? 0 : Number(maxRow.maxIdx) + 1;

      const newSeg: typeof sessionSegments.$inferInsert = {
        id: crypto.randomUUID(),
        sessionId,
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
        segmentationSource: "live",
        createdAt: now,
        updatedAt: now,
      };
      const [inserted] = await tx.insert(sessionSegments).values(newSeg).returning();
      const insertedSeg = inserted as unknown as SegmentRow;

      // M2.1 (#56) — segment.opened, plus session.created on the very first
      // segment for this session (nextIdx === 0 ⇒ no prior segments existed).
      if (nextIdx === 0) {
        pendingEvents.push({
          type: "session.created",
          sessionId,
          projectId: insertedSeg.projectId,
          segmentId: insertedSeg.id,
        });
      }
      pendingEvents.push({
        type: "segment.opened",
        sessionId,
        segmentId: insertedSeg.id,
        segmentIdx: insertedSeg.segmentIdx,
        startedAt: insertedSeg.startedAt.toISOString(),
        boundaryReason: insertedSeg.boundaryReason,
        projectId: insertedSeg.projectId,
      });

      return insertedSeg;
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

      // M2.1 (#56) — segment.closed
      pendingEvents.push({
        type: "segment.closed",
        sessionId: seg.sessionId,
        segmentId: seg.id,
        endedAt: endedAt.toISOString(),
        boundaryReason: reason,
        durationMs,
      });
    },

    async applySpan(seg: SegmentRow, span: Partial<SpanRow>): Promise<void> {
      const spanDate = span.startNs
        ? new Date(Number(span.startNs) / 1_000_000)
        : null;
      const newLastActivity =
        spanDate && spanDate > seg.lastActivityAt ? spanDate : seg.lastActivityAt;

      // Build updated traceIdsCsv
      let newTraceIdsCsv = seg.traceIdsCsv ?? "";
      if (span.traceId) {
        const ids = newTraceIdsCsv ? newTraceIdsCsv.split(",") : [];
        if (!ids.includes(span.traceId)) {
          ids.push(span.traceId);
          newTraceIdsCsv = ids.join(",");
        }
      }

      // Extract costUsd from span attributes if available
      const attrs = span.attributes ?? {};
      const spanCost = typeof attrs["cost.usd"] === "number" ? attrs["cost.usd"] : 0;

      // Update in-memory segment immediately (so lastActivityAt and traceIdsCsv
      // are correct for subsequent idle-gap + EC-6 checks within this batch).
      seg.spanCount++;
      seg.costUsd += spanCost;
      seg.lastActivityAt = newLastActivity;
      seg.traceIdsCsv = newTraceIdsCsv || null;

      // Defer DB write — register as dirty; flushDirtySegments() writes once per segment.
      dirtySegments.set(seg.id, seg);

      // M2.1 (#56) — span.added per inserted span. Subscribers use this to
      // animate per-segment span counts in real time. The DB-truth of
      // spanCount/costUsd lands in flushDirtySegments via session.updated.
      if (span.spanId && span.traceId) {
        pendingEvents.push({
          type: "span.added",
          sessionId: seg.sessionId,
          segmentId: seg.id,
          traceId: span.traceId,
          spanId: span.spanId,
          spanName: span.name ?? "",
        });
      }
    },

    async resolveSessionId(span: Partial<SpanRow>): Promise<string | null> {
      if (!span.traceId) return null;
      // Look up trace's sessionId from the traces table
      const [traceRow] = await tx
        .select({ sessionId: traces.sessionId })
        .from(traces)
        .where(eq(traces.traceId, span.traceId))
        .limit(1);
      return traceRow?.sessionId ?? null;
    },

    async manualOverlapsBoundary(sessionId: string, candidateAt: Date): Promise<boolean> {
      // Check if any manual-override segment covers the candidateAt point.
      // Use ISO string for Date params in sql templates — postgres-js driver
      // cannot bind Date objects in raw sql() template expressions.
      const candidateIso = candidateAt.toISOString();
      const rows = await tx
        .select({ id: sessionSegments.id })
        .from(sessionSegments)
        .where(
          and(
            eq(sessionSegments.sessionId, sessionId),
            sql`${sessionSegments.manualOverride} = 1`,
            sql`${sessionSegments.startedAt} <= ${candidateIso}::timestamptz`,
            sql`(${sessionSegments.endedAt} IS NULL OR ${sessionSegments.endedAt} >= ${candidateIso}::timestamptz)`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };

  // Flush deferred applySpan writes: one UPDATE per dirty segment.
  async function flushDirtySegments(): Promise<void> {
    for (const seg of dirtySegments.values()) {
      const isOpen = seg.endedAt === null;
      const updateSet: Partial<typeof sessionSegments.$inferInsert> = {
        spanCount: seg.spanCount,
        costUsd: seg.costUsd,
        lastActivityAt: seg.lastActivityAt,
        traceIdsCsv: seg.traceIdsCsv,
        updatedAt: new Date(),
      };
      if (isOpen) {
        updateSet.durationMs = seg.lastActivityAt.getTime() - seg.startedAt.getTime();
      } else if (seg.endedAt && seg.lastActivityAt > seg.endedAt) {
        // Bug #57: a closed segment received late spans (within the segmenter's
        // LATE_SPAN_REOPEN_WINDOW_MS) whose activity advanced past the original
        // close point. Extend ended_at and recompute durationMs so the segment
        // reflects its true lifecycle rather than freezing at the early close.
        // Pair with <LateSpanBadge> in the dashboard (M3 work) to surface this.
        //
        // QA-HIGH-1: CAS guard on the late-extension UPDATE. Two concurrent
        // OTLP batches can each see the same original ended_at and race to
        // extend it; the second writer would otherwise overwrite the first
        // with its own (possibly earlier) lastActivityAt. Predicate
        // `ended_at < lastActivityAt` makes the extension monotonic — the
        // loser becomes a no-op rather than going backward.
        const newEndedAt = seg.lastActivityAt;
        updateSet.endedAt = newEndedAt;
        updateSet.durationMs = newEndedAt.getTime() - seg.startedAt.getTime();
        // Mutate the in-memory copy so subsequent applies in the same batch
        // see the new endedAt for the late-span window check.
        seg.endedAt = newEndedAt;
        await tx
          .update(sessionSegments)
          .set(updateSet)
          .where(
            and(
              eq(sessionSegments.id, seg.id),
              sql`${sessionSegments.endedAt} < ${newEndedAt.toISOString()}::timestamptz`,
            ),
          );
        // M2.1 (#56) — session.updated also covers late-extended closed segs
        // so subscribers see the new endedAt + durationMs without a refetch.
        pendingEvents.push({
          type: "session.updated",
          sessionId: seg.sessionId,
          segmentId: seg.id,
          spanCount: seg.spanCount,
          costUsd: seg.costUsd,
        });
        continue;
      }
      await tx
        .update(sessionSegments)
        .set(updateSet)
        .where(eq(sessionSegments.id, seg.id));

      // M2.1 (#56) — session.updated per dirty segment. Coalesces a batch of
      // span.added into one summary tick subscribers use to refresh the
      // segment row's authoritative spanCount + costUsd.
      pendingEvents.push({
        type: "session.updated",
        sessionId: seg.sessionId,
        segmentId: seg.id,
        spanCount: seg.spanCount,
        costUsd: seg.costUsd,
      });
    }
    dirtySegments.clear();
  }

  return { deps, flushDirtySegments };
}
