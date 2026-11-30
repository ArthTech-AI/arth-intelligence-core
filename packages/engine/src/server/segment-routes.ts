/**
 * Session segment mutation routes.
 *
 *   POST /api/sessions/:sessionId/segments/merge  — merge two adjacent segments
 *   POST /api/sessions/:sessionId/segments/split  — split a segment at a span
 *   POST /api/sessions/:sessionId/segments/reset  — delete all segments and re-run backfill
 */

import type { Hono } from "hono";
import { eq, sql, and } from "drizzle-orm";
import { spans, sessionSegments } from "../state/schema.js";
import { getDb, serializeBigInt } from "./utils.js";

// ─── Helpers (used by merge and split handlers) ───────────────────────────────

/** Compute the most-frequently occurring skill.name across a set of spans. */
function computeDominantSkill(spanList: typeof spans.$inferSelect[]): string | null {
  const skillCounts = new Map<string, number>();
  for (const s of spanList) {
    const skill = s.attributes?.["skill.name"];
    if (typeof skill === "string" && skill) {
      skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
    }
  }
  if (skillCounts.size === 0) return null;
  return [...skillCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** Sum cost.usd attribute values across a set of spans. */
function computeCost(spanList: typeof spans.$inferSelect[]): number {
  return spanList.reduce((sum, s) => {
    const c = s.attributes?.["cost.usd"];
    return sum + (typeof c === "number" ? c : 0);
  }, 0);
}

// ─── Route registration ───────────────────────────────────────────────────────

export function registerSegmentRoutes(app: Hono): void {
  // ─── Session segment mutation routes ─────────────────────────────────────────

  /**
   * POST /api/sessions/:sessionId/segments/merge
   * Body: { fromIdx: number, toIdx: number }
   *
   * Merges two adjacent segments into the first. Sets manual_override=1,
   * boundary_reason='manual', segmentation_source='manual'. Renumbers later
   * segments. If the gap between segments is >60s, the 200 response includes
   * a warning field.
   *
   * Idempotent: if toIdx segment already doesn't exist, returns current state.
   */
  app.post("/api/sessions/:sessionId/segments/merge", async (c) => {
    const { sessionId } = c.req.param();

    let body: { fromIdx?: unknown; toIdx?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const fromIdx = Number(body.fromIdx);
    const toIdx = Number(body.toIdx);

    if (!Number.isFinite(fromIdx) || !Number.isFinite(toIdx)) {
      return c.json({ error: "fromIdx and toIdx must be numbers" }, 400);
    }

    if (toIdx !== fromIdx + 1) {
      return c.json({ error: "Can only merge adjacent segments" }, 400);
    }

    try {
      const db = getDb();

      const result = await db.transaction(async (tx) => {
        // Load both segments
        const [fromSeg] = await tx
          .select()
          .from(sessionSegments)
          .where(
            and(
              eq(sessionSegments.sessionId, sessionId),
              eq(sessionSegments.segmentIdx, fromIdx),
            ),
          );

        if (!fromSeg) {
          return { notFound: `Segment ${fromIdx} not found` };
        }

        const [toSeg] = await tx
          .select()
          .from(sessionSegments)
          .where(
            and(
              eq(sessionSegments.sessionId, sessionId),
              eq(sessionSegments.segmentIdx, toIdx),
            ),
          );

        // Idempotent: toSeg already merged/missing → return current from state
        if (!toSeg) {
          return { idempotent: true, segment: fromSeg };
        }

        // Compute time gap for warning
        let warning: string | undefined;
        if (fromSeg.endedAt && toSeg.startedAt) {
          const gapMs = toSeg.startedAt.getTime() - fromSeg.endedAt.getTime();
          if (gapMs > 60_000) {
            const gapMin = Math.round(gapMs / 60_000);
            warning = `Merging across a ${gapMin}m gap; resulting durationMs will include dead time`;
          }
        }

        // Union traceIdsCsv
        const fromIds = fromSeg.traceIdsCsv ? fromSeg.traceIdsCsv.split(",").filter(Boolean) : [];
        const toIds = toSeg.traceIdsCsv ? toSeg.traceIdsCsv.split(",").filter(Boolean) : [];
        const mergedIds = [...new Set([...fromIds, ...toIds])];
        const mergedTraceIdsCsv = mergedIds.length > 0 ? mergedIds.join(",") : null;

        // Recompute durationMs from the merged span
        const mergedStartedAt = fromSeg.startedAt;
        const mergedEndedAt = toSeg.endedAt ?? toSeg.lastActivityAt;
        const mergedDurationMs = mergedEndedAt.getTime() - mergedStartedAt.getTime();
        const mergedLastActivityAt = toSeg.lastActivityAt > fromSeg.lastActivityAt
          ? toSeg.lastActivityAt
          : fromSeg.lastActivityAt;

        // Recompute dominantSkill: query all spans from merged trace IDs, pick mode skill
        let dominantSkill: string | null = null;
        if (mergedIds.length > 0) {
          const spanRows = await tx
            .select({ attributes: spans.attributes })
            .from(spans)
            .where(sql`${spans.traceId} IN ${sql`(${sql.join(mergedIds.map((id) => sql`${id}`), sql`, `)})`}`);

          const skillCounts = new Map<string, number>();
          for (const row of spanRows) {
            const skillName = row.attributes?.["skill.name"];
            if (typeof skillName === "string" && skillName) {
              skillCounts.set(skillName, (skillCounts.get(skillName) ?? 0) + 1);
            }
          }
          if (skillCounts.size > 0) {
            dominantSkill = [...skillCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
          }
        }

        // Update fromSeg
        const [updatedSeg] = await tx
          .update(sessionSegments)
          .set({
            endedAt: mergedEndedAt,
            lastActivityAt: mergedLastActivityAt,
            spanCount: fromSeg.spanCount + toSeg.spanCount,
            costUsd: fromSeg.costUsd + toSeg.costUsd,
            traceIdsCsv: mergedTraceIdsCsv,
            durationMs: mergedDurationMs,
            dominantSkill,
            manualOverride: 1,
            boundaryReason: "manual",
            segmentationSource: "manual",
            updatedAt: new Date(),
          })
          .where(eq(sessionSegments.id, fromSeg.id))
          .returning();

        // Delete toSeg
        await tx.delete(sessionSegments).where(eq(sessionSegments.id, toSeg.id));

        // Renumber subsequent segments
        await tx.execute(sql`
          UPDATE session_segments
          SET segment_idx = segment_idx - 1, updated_at = NOW()
          WHERE session_id = ${sessionId} AND segment_idx > ${toIdx}
        `);

        return { segment: updatedSeg, warning };
      });

      if ("notFound" in result) {
        return c.json({ error: result.notFound }, 404);
      }

      if ("idempotent" in result && result.idempotent) {
        return c.json(serializeBigInt({ segment: result.segment }));
      }

      const response: Record<string, unknown> = { segment: result.segment };
      if (result.warning) response.warning = result.warning;

      return c.json(serializeBigInt(response));
    } catch (err) {
      console.error("[api/sessions/segments/merge] failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Internal server error" }, 500);
    }
  });

  /**
   * POST /api/sessions/:sessionId/segments/split
   * Body: { segmentIdx: number, splitAtSpanId: string }
   *
   * Splits a segment at the given span. Spans with startNs < split span's startNs
   * stay in the original; spans >= go to the new segment. Both halves get
   * manual_override=1, boundary_reason='manual', segmentation_source='manual'.
   * Recomputes traceIdsCsv per origin rule (trace belongs to whichever half
   * contains its first-arrival span).
   */
  app.post("/api/sessions/:sessionId/segments/split", async (c) => {
    const { sessionId } = c.req.param();

    let body: { segmentIdx?: unknown; splitAtSpanId?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const segmentIdx = Number(body.segmentIdx);
    if (!Number.isFinite(segmentIdx)) {
      return c.json({ error: "segmentIdx must be a number" }, 400);
    }

    const splitAtSpanId = String(body.splitAtSpanId ?? "");
    if (!splitAtSpanId) {
      return c.json({ error: "splitAtSpanId is required" }, 400);
    }

    try {
      const db = getDb();

      const result = await db.transaction(async (tx) => {
        // Load the segment
        const [seg] = await tx
          .select()
          .from(sessionSegments)
          .where(
            and(
              eq(sessionSegments.sessionId, sessionId),
              eq(sessionSegments.segmentIdx, segmentIdx),
            ),
          );
        if (!seg) return { notFound: `Segment ${segmentIdx} not found` };

        // Load the split span
        const [splitSpan] = await tx
          .select()
          .from(spans)
          .where(eq(spans.spanId, splitAtSpanId));
        if (!splitSpan) return { notFound: `Span ${splitAtSpanId} not found` };

        if (!splitSpan.startNs) return { badRequest: "Split span has no startNs" };

        // Validate the span belongs to this segment via traceId membership.
        // A time-window check on Number-converted nanosecond timestamps drifts
        // by ~256ns at 2026 wall-clock magnitudes (above Number.MAX_SAFE_INTEGER),
        // making boundary splits (at the last span of an open segment) non-deterministic.
        const traceIds = seg.traceIdsCsv ? seg.traceIdsCsv.split(",").map((id) => id.trim()).filter(Boolean) : [];
        if (!splitSpan.traceId || !traceIds.includes(splitSpan.traceId)) {
          return {
            badRequest: `Span ${splitAtSpanId} (trace ${splitSpan.traceId ?? "null"}) does not belong to segment ${segmentIdx}`,
          };
        }

        // Load all spans for this segment via traceIdsCsv
        let allSpans: typeof spans.$inferSelect[] = [];
        if (traceIds.length > 0) {
          allSpans = await tx
            .select()
            .from(spans)
            .where(sql`${spans.traceId} IN ${sql`(${sql.join(traceIds.map((id) => sql`${id}`), sql`, `)})`}`)
            .orderBy(spans.startNs);
        }

        const splitStartNs = splitSpan.startNs!;

        // Partition spans: first half < split point, second half >= split point
        const firstHalfSpans = allSpans.filter(
          (s) => s.startNs !== null && s.startNs < splitStartNs,
        );
        const secondHalfSpans = allSpans.filter(
          (s) => s.startNs !== null && s.startNs >= splitStartNs,
        );

        // Determine trace ownership per origin rule:
        // A trace belongs to the half where its first-arrival span falls.
        const traceFirstHalf = new Set<string>();
        const traceSecondHalf = new Set<string>();

        // Map traceId → earliest startNs
        const traceEarliestNs = new Map<string, bigint>();
        for (const s of allSpans) {
          if (!s.traceId || s.startNs === null) continue;
          const current = traceEarliestNs.get(s.traceId);
          if (current === undefined || s.startNs < current) {
            traceEarliestNs.set(s.traceId, s.startNs);
          }
        }
        for (const [tId, earliest] of traceEarliestNs) {
          if (earliest < splitStartNs) {
            traceFirstHalf.add(tId);
          } else {
            traceSecondHalf.add(tId);
          }
        }

        // First half stats
        const firstTraceIdsCsv = [...traceFirstHalf].join(",") || null;
        const secondTraceIdsCsv = [...traceSecondHalf].join(",") || null;

        const firstEndedAt = firstHalfSpans.length > 0
          ? new Date(Number(firstHalfSpans[firstHalfSpans.length - 1].startNs ?? 0n) / 1_000_000)
          : seg.startedAt;
        const firstLastActivity = firstEndedAt;
        const firstDurationMs = firstEndedAt.getTime() - seg.startedAt.getTime();

        const secondStartedAt = new Date(Number(splitStartNs) / 1_000_000);
        const secondEndedAt = seg.endedAt;
        const secondLastActivity = secondHalfSpans.length > 0
          ? new Date(
            Math.max(
              ...secondHalfSpans.map((s) => (s.startNs ? Number(s.startNs) / 1_000_000 : 0)),
            ),
          )
          : secondStartedAt;
        const secondDurationMs = secondEndedAt
          ? secondEndedAt.getTime() - secondStartedAt.getTime()
          : secondLastActivity.getTime() - secondStartedAt.getTime();

        const now = new Date();

        // Update original segment (first half)
        const [updatedFirst] = await tx
          .update(sessionSegments)
          .set({
            endedAt: firstEndedAt,
            lastActivityAt: firstLastActivity,
            spanCount: firstHalfSpans.length,
            costUsd: computeCost(firstHalfSpans),
            traceIdsCsv: firstTraceIdsCsv,
            durationMs: firstDurationMs,
            dominantSkill: computeDominantSkill(firstHalfSpans),
            manualOverride: 1,
            boundaryReason: "manual",
            segmentationSource: "manual",
            updatedAt: now,
          })
          .where(eq(sessionSegments.id, seg.id))
          .returning();

        // Increment subsequent segment indices to make room for new segment
        await tx.execute(sql`
          UPDATE session_segments
          SET segment_idx = segment_idx + 1, updated_at = NOW()
          WHERE session_id = ${sessionId} AND segment_idx > ${segmentIdx}
        `);

        // Insert new segment (second half) at segmentIdx + 1
        const [newSeg] = await tx
          .insert(sessionSegments)
          .values({
            id: crypto.randomUUID(),
            sessionId,
            projectId: seg.projectId,
            segmentIdx: segmentIdx + 1,
            startedAt: secondStartedAt,
            endedAt: secondEndedAt,
            lastActivityAt: secondLastActivity,
            boundaryReason: "manual",
            spanCount: secondHalfSpans.length,
            traceIdsCsv: secondTraceIdsCsv,
            costUsd: computeCost(secondHalfSpans),
            durationMs: secondDurationMs,
            dominantSkill: computeDominantSkill(secondHalfSpans),
            manualOverride: 1,
            segmentationSource: "manual",
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        return { firstSegment: updatedFirst, secondSegment: newSeg };
      });

      if ("notFound" in result) {
        return c.json({ error: result.notFound }, 404);
      }
      if ("badRequest" in result) {
        return c.json({ error: result.badRequest }, 400);
      }

      return c.json(
        serializeBigInt({
          firstSegment: result.firstSegment,
          secondSegment: result.secondSegment,
        }),
      );
    } catch (err) {
      console.error("[api/sessions/segments/split] failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Internal server error" }, 500);
    }
  });

  /**
   * POST /api/sessions/:sessionId/segments/reset
   *
   * Deletes ALL session_segments rows for the session (including manual overrides)
   * and re-runs the backfill segmenter to restore auto-detected boundaries.
   * Returns { rebuiltSegmentCount: N }.
   */
  app.post("/api/sessions/:sessionId/segments/reset", async (c) => {
    const { sessionId } = c.req.param();

    try {
      const db = getDb();

      // Dynamic import to avoid circular dependency issues at module load time
      const { resetAndBackfillSession } = await import("../scripts/backfill-segments.js");
      const rebuiltSegmentCount = await resetAndBackfillSession(db, sessionId);

      return c.json({ rebuiltSegmentCount });
    } catch (err) {
      console.error("[api/sessions/segments/reset] failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Internal server error" }, 500);
    }
  });
}
