/**
 * Session segment boundary detection.
 *
 * Pure-ish function with injected DB ops (SegmenterDeps) so it can be
 * unit-tested without a live PostgreSQL connection.
 *
 * Boundary types:
 *   session_start  — first span of a session (or after a closed segment)
 *   idle_gap       — no spans for > ARTH_IDLE_THRESHOLD_MS
 *   pr_complete    — /pr skill root span finished OK (gated on ARTH_PR_BOUNDARY_ENABLED)
 *   context_restart — context-restart-advised event (gated on ARTH_RESTART_BOUNDARY_ENABLED)
 *
 * EC-6 (trace straddling): when a late-arriving span belongs to a trace_id
 * that was already assigned to a (possibly closed) segment, it routes to that
 * segment via findSegmentForTrace — NOT to the currently-open segment.
 */

import type { SpanRow } from "../state/schema.js";
import type { NormalizeResult } from "../ingestion/otlp-normalize.js";

// ─── Env config (defaults inline — no Zod, matches project pattern) ──────────

// Threshold is captured at load — server.ts validates it (see resolveIdleThresholdMs).
const IDLE_THRESHOLD_MS = Number(process.env.ARTH_IDLE_THRESHOLD_MS ?? 12 * 60 * 1000);

/**
 * Bug #57 — late-span reopen window.
 *
 * When a span arrives whose trace_id was already routed to a CLOSED segment,
 * we extend that segment's ended_at + duration_ms iff the span lands within
 * this many ms of the close point. Beyond it, the trace's late activity is
 * far enough past the closure that it belongs to the current work cluster
 * instead — open a new segment for it.
 *
 * 5 min chosen to match the roadmap acceptance criterion (M1.2).
 */
const LATE_SPAN_REOPEN_WINDOW_MS = 5 * 60 * 1000;

// ATTACK-5 fix: flag checks are FUNCTIONS, not module-level constants. Module-level
// constants are captured once at import and tests cannot exercise the true path via
// vi.stubEnv. Functions re-evaluate on every call, allowing test coverage of both
// branches and runtime flag flips without redeploy.
function isPrBoundaryEnabled(): boolean {
  return (process.env.ARTH_PR_BOUNDARY_ENABLED ?? "false") === "true";
}
function isRestartBoundaryEnabled(): boolean {
  return (process.env.ARTH_RESTART_BOUNDARY_ENABLED ?? "false") === "true";
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SegmentRow {
  id: string;
  sessionId: string;
  projectId: string | null;
  segmentIdx: number;
  startedAt: Date;
  endedAt: Date | null;
  lastActivityAt: Date;
  boundaryReason: string;
  spanCount: number;
  traceIdsCsv: string | null;
  costUsd: number;
  durationMs: number | null;
  dominantSkill: string | null;
  manualOverride: number;
  segmentationSource: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SegmenterDeps {
  /** Find the currently-open segment for a session (endedAt IS NULL). */
  findOpenSegment(sessionId: string): Promise<SegmentRow | null>;

  /** Find the segment that owns a given traceId (for late-arriving spans). */
  findSegmentForTrace(sessionId: string, traceId: string): Promise<SegmentRow | null>;

  /** Create a new open segment at the given time with the given boundary reason. */
  openSegment(sessionId: string, at: Date, reason: string, projectId?: string | null): Promise<SegmentRow>;

  /** Close a segment, setting endedAt and boundaryReason. */
  closeSegment(seg: SegmentRow, endedAt: Date, reason: string): Promise<void>;

  /** Apply a span to a segment: update spanCount, costUsd, lastActivityAt, traceIdsCsv. */
  applySpan(seg: SegmentRow, span: Partial<SpanRow>): Promise<void>;

  /** Resolve sessionId for a span — walks to root trace if span.sessionId is null. */
  resolveSessionId(span: Partial<SpanRow>): Promise<string | null>;

  /**
   * Check if a manual-override segment boundary overlaps the candidate close time.
   * boundary-scoped: only checks segments for this session where manualOverride=1
   * and the boundary point falls within [segment.startedAt, segment.endedAt].
   */
  manualOverlapsBoundary(sessionId: string, candidateAt: Date): Promise<boolean>;
}

// ─── Boundary detection helpers ───────────────────────────────────────────────

/**
 * Returns true iff the span represents a completed /pr skill root span.
 * Requires: span.attributes["skill.name"] === "pr" AND status OK AND parentSpanId null.
 * Gated on ARTH_PR_BOUNDARY_ENABLED.
 */
export function isPrSkillComplete(span: Partial<SpanRow>): boolean {
  if (!isPrBoundaryEnabled()) return false;
  const attrs = span.attributes ?? {};
  const skillName = attrs["skill.name"];
  if (skillName !== "pr") return false;
  if (span.parentSpanId !== null && span.parentSpanId !== undefined) return false;
  const statusCode = attrs["_status_code"];
  return statusCode === "OK";
}

/**
 * Returns true iff the span carries a context-restart-advised signal.
 * Checks both span.attributes["prompt.classification"] and span.eventType.
 * Gated on ARTH_RESTART_BOUNDARY_ENABLED.
 */
export function isContextRestartAdvised(span: Partial<SpanRow>): boolean {
  if (!isRestartBoundaryEnabled()) return false;
  const attrs = span.attributes ?? {};
  if (attrs["prompt.classification"] === "context_restart_advised") return true;
  if (span.eventType === "context_restart_advised") return true;
  return false;
}

/**
 * Returns true iff the span represents the end of a Claude Code session
 * (the user quit CC). Without closing the segment here, the segment row
 * stays endedAt=NULL forever and the dashboard reports it as live until
 * the 60s liveness window expires — but never sets ended_at.
 *
 * Bug #57 tightening: require BOTH the explicit hook span name AND a
 * root span (no parent). The previous matcher accepted any span carrying
 * `event.type=SessionEnd` as an attribute, which fired on hook context
 * spans (notification, pre_compact) that propagated the attribute from
 * resource scope. Result: real sessions had segments closing 2
 * minutes after start while CC was still running. The hook contract is
 * that exactly one root span with name='session.end' is emitted per quit.
 */
export function isSessionEnd(span: Partial<SpanRow>): boolean {
  if (span.name !== "session.end") return false;
  if (span.parentSpanId !== null && span.parentSpanId !== undefined) return false;
  return true;
}

// ─── Nano to Date helper ──────────────────────────────────────────────────────

function nanoToDate(ns: bigint | null | undefined): Date | null {
  if (ns === null || ns === undefined) return null;
  return new Date(Number(ns) / 1_000_000);
}

// ─── Group spans by sessionId ─────────────────────────────────────────────────

async function groupSpansBySession(
  spans: Partial<SpanRow>[],
  resolveSessionId: (span: Partial<SpanRow>) => Promise<string | null>,
): Promise<Map<string, Partial<SpanRow>[]>> {
  const bySession = new Map<string, Partial<SpanRow>[]>();

  for (const span of spans) {
    const sessionId = await resolveSessionId(span);
    if (!sessionId) {
      // EC — null sessionId: silently skip
      console.debug(
        `[segmenter] skipping span ${span.spanId ?? "unknown"} — no sessionId resolved`,
      );
      continue;
    }
    const list = bySession.get(sessionId);
    if (list) {
      list.push(span);
    } else {
      bySession.set(sessionId, [span]);
    }
  }

  // Sort each session's spans by startNs ascending
  for (const [, sessionSpans] of bySession) {
    sessionSpans.sort((a, b) => {
      const aNs = a.startNs ?? BigInt(0);
      const bNs = b.startNs ?? BigInt(0);
      return aNs < bNs ? -1 : aNs > bNs ? 1 : 0;
    });
  }

  return bySession;
}

// ─── Main segmenter ───────────────────────────────────────────────────────────

/**
 * Apply session-segment boundary detection to a batch of normalized spans.
 *
 * Called inside the persistNormalized() transaction after span upserts.
 * Returns the number of spans actually routed to segments.
 *
 * Performance: uses an in-batch traceId→segment cache to reduce DB round-trips
 * for the findSegmentForTrace path from O(N_spans) to O(N_distinct_traces).
 * For best performance, pair with deferred applySpan flushing — see
 * buildDeferredSegmenterDeps() in server.ts.
 */
export async function applySegmenterToBatch(
  deps: SegmenterDeps,
  normalized: NormalizeResult,
): Promise<number> {
  if (normalized.spans.length === 0) return 0;

  const bySession = await groupSpansBySession(normalized.spans, deps.resolveSessionId);
  let totalRouted = 0;

  for (const [sessionId, spansSorted] of bySession) {
    if (!sessionId) continue; // explicit guard (groupSpansBySession already skips these)

    // Get projectId from first span's trace
    const firstSpan = spansSorted[0];
    const traceRow = firstSpan.traceId
      ? normalized.traces.get(firstSpan.traceId)
      : null;
    const projectId = traceRow?.projectId ?? null;

    let openSeg = await deps.findOpenSegment(sessionId);

    // In-batch cache: traceId → segment (avoids repeated DB lookups for spans
    // within the same trace in this batch).
    const traceSegmentCache = new Map<string, SegmentRow>();

    for (const span of spansSorted) {
      const spanStart = nanoToDate(span.startNs);
      const spanEnd = nanoToDate(span.endNs);

      if (!spanStart) continue; // can't segment a span with no start time

      // EC-6: late-arriving span for a trace already assigned to a segment.
      // Check in-batch cache first (O(1)), fall back to DB only on cache miss.
      if (span.traceId) {
        const cachedSeg = traceSegmentCache.get(span.traceId);
        if (cachedSeg) {
          await deps.applySpan(cachedSeg, span);
          totalRouted++;
          continue;
        }
        // Cache miss — check DB (handles cross-batch late arrivals)
        const assignedSeg = await deps.findSegmentForTrace(sessionId, span.traceId);
        if (assignedSeg) {
          // Bug #57: if the assigned segment is CLOSED, only route the span
          // there if it lands within the late-span reopen window. Beyond it,
          // the trace's late activity belongs to the current work cluster —
          // fall through and open a new segment. This prevents:
          //   (a) closed segments silently accumulating spans whose duration
          //       never advances past the original premature close point
          //   (b) traces that span huge idle gaps from getting permanently
          //       glued to a stale segment.
          if (assignedSeg.endedAt !== null) {
            // QA-WARN-1: respect manual_override. A user who manually closed a
            // segment must NOT have it silently re-extended by late OTLP
            // arrivals — that would invert the manual boundary semantics.
            // Fall through and let the span join the current open cluster.
            if (assignedSeg.manualOverride) {
              // fall through
            } else {
              const drift = spanStart.getTime() - assignedSeg.endedAt.getTime();
              if (drift > LATE_SPAN_REOPEN_WINDOW_MS) {
                // Don't cache — let the span flow into the open-segment path below.
                // The applySpan in flushDirtySegments will NOT extend this seg.
                // (cross-batch: same trace_id rebinds via openSegment after the
                //  fall-through; combined with claude-agents trace_id rotation
                //  on idle, this is the steady state).
                // fall through
              } else {
                // Within window — extend the closed segment.
                traceSegmentCache.set(span.traceId, assignedSeg);
                await deps.applySpan(assignedSeg, span);
                totalRouted++;
                continue;
              }
            }
          } else {
            // Open segment — route as before.
            traceSegmentCache.set(span.traceId, assignedSeg);
            await deps.applySpan(assignedSeg, span);
            totalRouted++;
            continue;
          }
        }
      }

      // No open segment — create one
      if (!openSeg) {
        openSeg = await deps.openSegment(sessionId, spanStart, "session_start", projectId);
      } else {
        // Check idle gap: EC-1 — strictly >, not >=
        const idleMs = spanStart.getTime() - openSeg.lastActivityAt.getTime();
        if (idleMs > IDLE_THRESHOLD_MS) {
          // DA fix #1: boundary-scoped manual-override check
          const manualBlocks = await deps.manualOverlapsBoundary(
            sessionId,
            openSeg.lastActivityAt,
          );
          if (!manualBlocks) {
            await deps.closeSegment(openSeg, openSeg.lastActivityAt, "idle_gap");
            openSeg = await deps.openSegment(sessionId, spanStart, "session_start", projectId);
          }
        }
      }

      await deps.applySpan(openSeg, span);
      totalRouted++;

      // Cache this traceId → openSeg mapping so subsequent spans in this batch
      // from the same trace are routed without a DB query.
      if (span.traceId) {
        traceSegmentCache.set(span.traceId, openSeg);
      }

      // Workflow-terminal triggers (feature-flagged)
      if (isPrSkillComplete(span)) {
        const closingAt = spanEnd ?? openSeg.lastActivityAt;
        const manualBlocks = await deps.manualOverlapsBoundary(sessionId, closingAt);
        if (!manualBlocks) {
          await deps.closeSegment(openSeg, closingAt, "pr_complete");
          openSeg = null;
        }
      } else if (isContextRestartAdvised(span)) {
        const closingAt = spanEnd ?? openSeg.lastActivityAt;
        const manualBlocks = await deps.manualOverlapsBoundary(sessionId, closingAt);
        if (!manualBlocks) {
          await deps.closeSegment(openSeg, closingAt, "context_restart");
          openSeg = null;
        }
      } else if (isSessionEnd(span)) {
        // Segments must close when CC quits, otherwise the dashboard reports
        // every quit session as "live" until the 60s liveness window lapses
        // and ended_at stays NULL forever.
        const closingAt = spanEnd ?? openSeg.lastActivityAt;
        const manualBlocks = await deps.manualOverlapsBoundary(sessionId, closingAt);
        if (!manualBlocks) {
          await deps.closeSegment(openSeg, closingAt, "session_end");
          openSeg = null;
        }
      }
    }
  }

  return totalRouted;
}
