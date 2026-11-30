import { isObserveOnly } from "./observation.js";
/**
 * Atomic OTLP persistence (traces/spans upsert, segmenter application, outcome finalize, idle sweep)
 * + post-commit SSE publish. Extracted verbatim from server.ts (tech-debt-god-objects.md US-2).
 */

import { eq, sql } from "drizzle-orm";
import { traces, spans } from "../state/schema.js";
import type { SpanRow } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { applySegmenterToBatch } from "../intelligence/segmenter.js";
import type { NormalizeResult } from "./otlp-normalize.js";
import { getEventBus } from "../api/sse-bus.js";
import type { ArthEventInput } from "../api/sse-bus.js";
import { classifyTraceOutcome, isTerminalSpan } from "../finalize/classify-trace-outcome.js";
import { buildSegmenterDeps } from "./segmentation.js";
import { classifySpanCosts } from "./classify-owner.js";
import { deriveNativeExperimentTag } from "./native-autotag.js";
import { isNativeAutoTagEnabled } from "../state/settings.js";

// ─── In-flight cost-classification tracking (issue #229) ────────────────────
// classifySpanCosts is fired post-commit WITHOUT awaiting (so classifier errors
// or latency never block span ingest). That makes its completion invisible to
// callers — the session-watcher's reconcile tick and test teardown used to just
// HOPE it had finished, which raced on slow machines:
//   - reconcileToolkitSynthFacts scaled a partial set of turn_cost_facts rows
//     (flaky r2-invariant assertions in CI), and
//   - test afterEach DELETEd traces while an insert was still in flight
//     ("turn_cost_facts_trace_id_traces_trace_id_fk" FK noise).
// We keep the fire-and-forget hot path but track every in-flight run so
// callers that DO need a barrier (watcher reconcile/stop, tests) can await
// flushPendingCostClassifications().
const pendingClassifications = new Set<Promise<void>>();

/**
 * Wait until every cost-classification task that was in flight AT CALL TIME
 * has settled. New tasks fired after the call are not awaited (no moving
 * target). Never rejects — classification errors are already caught + logged.
 */
export function flushPendingCostClassifications(): Promise<void> {
  return Promise.allSettled([...pendingClassifications]).then(() => undefined);
}

export async function persistNormalized(db: EngineDb, result: NormalizeResult): Promise<void> {
  if (result.traces.size === 0 && result.spans.length === 0) return;

  // Native auto-experiment tagging is OFF by default and toggled from the
  // dashboard. Read the (cached) flag once per batch, outside the tx.
  const autoTagEnabled = await isNativeAutoTagEnabled(db);

  // M2.1 (#56) — collect SSE events to publish AFTER the tx commits, so
  // subscribers never see events for rows that got rolled back.
  const pendingEvents: ArthEventInput[] = [];

  // Hoisted outside the transaction so post-commit code can reference it.
  // Populated inside the transaction callback as spans are inserted.
  const insertedSpans: Partial<SpanRow>[] = [];

  await db.transaction(async (tx) => {
    // Upsert trace aggregates
    for (const trace of result.traces.values()) {
      if (!trace.traceId) continue;
      await tx
        .insert(traces)
        .values({
          traceId: trace.traceId,
          sessionId: trace.sessionId ?? null,
          projectId: trace.projectId ?? null,
          tool: trace.tool ?? null,
          startedAt: trace.startedAt ?? null,
          endedAt: trace.endedAt ?? null,
          durationMs: trace.durationMs ?? null,
          spanCount: trace.spanCount ?? 0,
          skillName: trace.skillName ?? null,
          attributes: trace.attributes ?? null,
        })
        .onConflictDoUpdate({
          target: traces.traceId,
          set: {
            // A4 — ended_at must only ever advance. Late/out-of-order span batches
            // can arrive with an EXCLUDED.ended_at earlier than what we already
            // persisted. GREATEST preserves the furthest-seen endpoint and keeps
            // duration_ms from shrinking.
            endedAt: sql`GREATEST(${traces.endedAt}, EXCLUDED.ended_at)`,
            // Single-source skill: keep the first non-null skill the trace ever
            // saw. The normalizer computes the most-frequent skill per batch, so
            // COALESCE preserves it across later batches that may carry no skill
            // (e.g. trailing lifecycle spans) instead of nulling it back out.
            skillName: sql`COALESCE(${traces.skillName}, EXCLUDED.skill_name)`,
            // Bug #57: recompute duration_ms from the (monotonic) ended_at minus
            // traces.started_at. We use GREATEST(existing, incoming) for ended_at
            // so late arrivals never shrink the duration.
            durationMs: sql`CASE
              WHEN GREATEST(${traces.endedAt}, EXCLUDED.ended_at) IS NOT NULL AND ${traces.startedAt} IS NOT NULL
                THEN GREATEST(0, (EXTRACT(EPOCH FROM (GREATEST(${traces.endedAt}, EXCLUDED.ended_at) - ${traces.startedAt})) * 1000)::int)
              ELSE COALESCE(EXCLUDED.duration_ms, ${traces.durationMs})
            END`,
            spanCount: sql`(SELECT count(*) FROM spans WHERE trace_id = EXCLUDED.trace_id)`,
            attributes: sql`COALESCE(EXCLUDED.attributes, ${traces.attributes})`,
          },
        });
    }

    // Insert spans — ON CONFLICT DO NOTHING (spans are immutable once written).
    // Track which spans were actually inserted for idempotent segmenter application.
    // (insertedSpans is declared in outer scope so post-commit classifier can read it)
    for (const span of result.spans) {
      if (!span.spanId || !span.traceId || !span.name) continue;
      const inserted = await tx
        .insert(spans)
        .values({
          spanId: span.spanId,
          traceId: span.traceId,
          parentSpanId: span.parentSpanId ?? null,
          name: span.name,
          startNs: span.startNs ?? null,
          endNs: span.endNs ?? null,
          durationMs: span.durationMs ?? null,
          attributes: span.attributes ?? null,
          eventType: span.eventType ?? null,
          agentName: span.agentName ?? null,
          // Single source of truth for "which skill owns this span". Was silently
          // dropped here (column stayed 0/74592 NULL forever) while the raw
          // attribute survived in the JSONB blob — that mismatch is the root of
          // skill identity rendering differently in DAG vs Story vs Trace/Span.
          skillName: span.skillName ?? null,
          agentCostTier: span.agentCostTier ?? null,
          taskSubject: span.taskSubject ?? null,
        })
        .onConflictDoNothing()
        .returning({ spanId: spans.spanId });
      if (inserted.length > 0) {
        insertedSpans.push(span);
      }
    }

    // Apply segmenter only to newly-inserted spans (idempotency: retried batches skip dupes)
    if (insertedSpans.length > 0) {
      const segmenterResult: NormalizeResult = { traces: result.traces, spans: insertedSpans.filter((span) => !isObserveOnly(span.attributes)) };
      const { deps, flushDirtySegments } = buildSegmenterDeps(
        tx as unknown as EngineDb,
        pendingEvents,
      );
      await applySegmenterToBatch(deps, segmenterResult);
      // Flush deferred segment UPDATEs: one UPDATE per dirty segment instead of
      // one UPDATE per span. This keeps segmenter overhead close to O(1) per batch.
      await flushDirtySegments();

      // ── Outcome finalizer ─────────────────────────────────────────────────
      // For each trace that received a terminal span in this batch, fetch all
      // spans for that trace and compute outcome + errorCount.  We only fire
      // when a terminal span arrives so that incomplete (in-flight) traces are
      // never prematurely classified.
      const terminalTraceIds = new Set(
        insertedSpans
          .filter((s) => isTerminalSpan(s))
          .map((s) => s.traceId)
          .filter((id): id is string => id != null),
      );

      for (const traceId of terminalTraceIds) {
        const allSpans = await tx
          .select()
          .from(spans)
          .where(eq(spans.traceId, traceId));

        const { outcome, errorCount } = classifyTraceOutcome(allSpans);

        // Native auto-experiment tag: sessions that export native OTEL bypass
        // the session-watcher, so they never get the watcher's auto-tag and
        // vanish from /experiments. Stamp the equivalent tag here at finalize
        // (all spans are present), but only when the trace has no experiment
        // label yet — an explicit OTEL_RESOURCE_ATTRIBUTES tag or a watcher tag
        // always wins.
        const [traceRow] = await tx
          .select({ attributes: traces.attributes, startedAt: traces.startedAt })
          .from(traces)
          .where(eq(traces.traceId, traceId));

        const setValues: Partial<typeof traces.$inferInsert> = {
          outcome,
          outcomeSource: "inferred",
          errorCount,
        };

        const existingAttrs = (traceRow?.attributes ?? {}) as Record<string, unknown>;
        if (autoTagEnabled && !existingAttrs["arth.experiment"]) {
          const autoTag = deriveNativeExperimentTag(allSpans, traceRow?.startedAt ?? null);
          if (autoTag) {
            setValues.attributes = { ...existingAttrs, "arth.experiment": autoTag };
          }
        }

        await tx.update(traces).set(setValues).where(eq(traces.traceId, traceId));
      }

      // ── lastSpanAt — bump on every affected trace ─────────────────────────
      // Without this, traces.last_span_at stays NULL forever and the dashboard
      // can't compute idle time. dashboard's deriveLifecycleState falls back
      // to "stale" on null lastSpanAt; downstream session aggregation can't
      // tell live vs idle vs abandoned. Single UPDATE per trace, computed
      // from MAX(end_ns) on persisted spans (covers all spans for that trace,
      // not just the ones in this batch — handles late-arriving spans).
      const affectedTraceIds = new Set(
        insertedSpans
          .map((s) => s.traceId)
          .filter((id): id is string => id != null),
      );
      for (const traceId of affectedTraceIds) {
        // A3 — use GREATEST so late spans on outcome-set traces advance
        // last_span_at but never retreat it. Without GREATEST, a NULL subquery
        // result (all spans lack end_ns) would clear a previously-set timestamp
        // and cause the idle sweeper to mark a live trace as abandoned.
        await tx.execute(sql`
          UPDATE traces
          SET span_count = (SELECT count(*) FROM spans WHERE trace_id = ${traceId}),
          last_span_at = GREATEST(
            last_span_at,
            (SELECT to_timestamp(MAX(end_ns) / 1e9)
             FROM spans
             WHERE trace_id = ${traceId} AND end_ns IS NOT NULL)
          )
          WHERE trace_id = ${traceId}
        `);
      }

      // ── Idle-abandoned sweeper — runs once per ingest batch ───────────────
      // When the user closes Claude Code without firing session.end (quick
      // exit, crash, OS shutdown), no terminal span ever arrives → outcome
      // stays NULL forever and the dashboard renders the trace as Live
      // indefinitely. This sweeper marks any trace with NULL outcome whose
      // lastSpanAt is older than the threshold as 'abandoned' — matches the
      // contract documented in classify-trace-outcome.ts (caller is
      // responsible for the stale threshold).
      //
      // Cheap: only matches stale rows; an index on (outcome, last_span_at)
      // makes this sub-millisecond. No background job needed — every ingest
      // batch sweeps incidentally.
      await tx.execute(sql`
        UPDATE traces
        SET outcome = 'abandoned', outcome_source = 'idle_timeout'
        WHERE outcome IS NULL
          AND last_span_at IS NOT NULL
          AND last_span_at < NOW() - INTERVAL '30 minutes'
          AND EXISTS (
            SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id
              AND COALESCE(s.attributes->>'arth.observe_only', 'false') <> 'true'
          )
      `);
    }
  });

  // M2.1 (#56) — publish post-commit. Catch-and-log per event so a single
  // listener throwing doesn't break ingestion or skip remaining events.
  if (pendingEvents.length > 0) {
    const bus = getEventBus();
    for (const event of pendingEvents) {
      try {
        bus.publish(event);
      } catch (err) {
        console.error(
          "[sse] publish failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  // CAP Phase 3 (DA#2) — post-commit cost classification.
  // Runs outside the write txn so classifier errors cannot roll back span ingest.
  // Covers both the OTLP /v1/traces path and the session-watcher JSONL path
  // (both routes call persistNormalized, so one hook here serves both).
  //
  // IMPORTANT: pass only the COMMITTED span IDs (those returned by the
  // .returning() insert), NOT result.spans (the full input batch). This
  // matches the classifier's own docstring contract and avoids redundant
  // re-classification on retried batches where the same spans appear twice.
  const committedSpanIds = insertedSpans
    .map((s) => s.spanId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  if (committedSpanIds.length > 0) {
    const task = classifySpanCosts(db, committedSpanIds).catch((err) => {
      console.error(
        "[classify-owner] enrichment failed:",
        err instanceof Error ? err.message : String(err),
      );
    });
    pendingClassifications.add(task);
    void task.finally(() => pendingClassifications.delete(task));
  }
}
