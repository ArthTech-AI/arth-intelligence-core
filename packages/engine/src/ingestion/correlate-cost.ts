/**
 * Cost correlation — denormalizes claude_code.cost.usage data points into
 * traces.cost_usd within the same DB transaction as the metrics insert.
 *
 * Two correlation paths:
 *   1. FAST PATH: dp.traceIdAttr present → direct UPDATE traces by trace_id.
 *   2. FALLBACK: time-window query against spans.start_ns / spans.end_ns
 *      (bigint columns, Postgres-side comparison — never routed through JS Number).
 *      After a successful fallback match, the metric row is back-filled with the
 *      resolved trace_id_attr so the GET /api/traces/:id/cost perModel + datapoints
 *      queries (which filter by trace_id_attr) include fallback-correlated rows
 *      (red-team ATTACK-5).
 *
 * Both paths COALESCE-add to existing cost_usd (never overwrite with 0).
 * Both paths set cost_source = 'native_exact'.
 *
 * CAP Phase 3 (P3.3): traces.model is NO LONGER updated here.  Per-turn model
 * now lives in turn_cost_facts.model (populated by classify-owner.ts from
 * spans.attributes['model']).  traces.model remains as a legacy best-effort
 * fallback column for queries that haven't migrated to the fact table yet, but
 * the first-write-wins COALESCE collapse that discarded every model after the
 * first has been removed.  The trace-level reference total (traces.cost_usd)
 * continues to be maintained here.
 *
 * IDEMPOTENCY CONTRACT (red-team ATTACK-1 / REVIEW-4):
 * This function is NOT idempotent on its own — calling it twice with the same
 * datapoints WILL double-count cost. Callers MUST pre-dedup via the metrics
 * table's unique index (metric_name, time_unix_nano, attributes_hash) and only
 * pass datapoints whose insert actually succeeded (`.returning()` after
 * `onConflictDoNothing`). The /v1/metrics handler does this by filtering
 * normalized.datapoints to the set returned by the ON CONFLICT DO NOTHING
 * insert before invoking correlateCostToTraces.
 *
 * CRITICAL INVARIANTS (PR #45 lesson, locked in scope_hash):
 * - Bigint nano times NEVER round-trip through Number(bigint) / 1_000_000.
 * - All time-window comparisons happen in Postgres on ::bigint columns.
 * - Time-window subquery filters out aborted spans (end_ns IS NULL) so
 *   incomplete traces never silently absorb cost from later traces.
 */

import { sql } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import type { NormalizedMetricDP } from "./otlp-metrics-normalize.js";

/** The only metric name we correlate to traces in v1. */
const COST_METRIC = "claude_code.cost.usage";

/**
 * Correlate cost data points to traces in a single DB transaction pass.
 * Must be called from within an existing transaction.
 *
 * @param tx  The Drizzle transaction object (or db) to execute SQL against.
 * @param datapoints  Normalized metric data points that were ACTUALLY inserted
 *                    (caller-side dedup against the unique index — see
 *                    IDEMPOTENCY CONTRACT above).
 * @returns           Set of trace_ids that received cost updates. Pass to
 *                    `propagateSegmentCost` to roll the new costs up into
 *                    `session_segments.cost_usd` (Bug #57 / M1.2).
 */
export async function correlateCostToTraces(
  tx: EngineDb,
  datapoints: NormalizedMetricDP[],
): Promise<Set<string>> {
  const touchedTraceIds = new Set<string>();
  for (const dp of datapoints) {
    // Only correlate the cost metric
    if (dp.metricName !== COST_METRIC) continue;
    // Skip data points with no cost value
    if (dp.valueDouble == null) continue;

    if (dp.traceIdAttr) {
      // ─── FAST PATH ─────────────────────────────────────────────────────────
      // trace.id attribute present → direct UPDATE by trace_id, no time math.
      // CAP P3.3: keep traces.cost_usd as the native reference total.
      // traces.model is NOT updated here — per-turn model is now in
      // turn_cost_facts.model (classify-owner.ts); first-write-wins removed.
      await tx.execute(sql`
        UPDATE traces
        SET
          cost_usd    = COALESCE(cost_usd, 0) + ${dp.valueDouble},
          cost_source = 'native_exact'
        WHERE trace_id = ${dp.traceIdAttr}
      `);
      touchedTraceIds.add(dp.traceIdAttr);
    } else if (dp.sessionIdAttr) {
      // ─── SESSION-ID PATH ───────────────────────────────────────────────────
      // session.id attribute present (e.g. claude_code.cost.usage emitted by
      // Claude Code's native OTEL — these carry session.id but never trace.id).
      // Match against traces.session_id and pick the most recent trace in that
      // session. This is the correct mapping because Claude Code reports cost
      // PER SESSION, not per trace — multiple traces inside one session share
      // the cost metric stream.
      //
      // Why this matters more than the time-window fallback: toolkit-hook spans
      // are typically zero-duration events (start_ns == end_ns), so
      // `start_ns <= time <= end_ns` per-individual-span never matches a real
      // metric timestamp. Without this path, native cost data silently never
      // lands on traces.cost_usd.
      const candidatesResult = await tx.execute<{ count: number }>(sql`
        SELECT COUNT(*)::int AS count
        FROM traces
        WHERE session_id = ${dp.sessionIdAttr}
      `);
      const candidates = Number(
        (candidatesResult as unknown as { rows?: Array<{ count: number }> }).rows?.[0]?.count ??
          (candidatesResult as unknown as Array<{ count: number }>)[0]?.count ??
          0,
      );

      if (candidates === 0) {
        // No trace for this session yet — could happen if cost metric arrives
        // before the first toolkit-hook trace span. Skip; metric is still in
        // the metrics table for later backfill.
        continue;
      }

      if (candidates > 1) {
        console.warn(
          `[correlate-cost] session ${dp.sessionIdAttr} has ${candidates} traces; ` +
            `attaching cost to the most recent (deferred to v2 per-trace distribution)`,
        );
      }

      // Pick a trace in the session to carry the native total. PREFER a
      // non-synth trace (the toolkit-hook / native trace) over the watcher's
      // 'claude-code-jsonl-synth' trace, then most-recent activity. This keeps
      // the synth trace's per-turn split_static facts authoritative for
      // hook-covered sessions (native lands on the hook trace, not the synth one,
      // so proRateNativeTotal never rescales the complete per-turn breakdown down
      // to an incomplete native total). For no-toolkit sessions where the synth
      // trace is the ONLY trace, it still wins the fallback so native
      // reconciliation is preserved.
      const resolvedResult = await tx.execute<{ trace_id: string }>(sql`
        SELECT trace_id
        FROM traces
        WHERE session_id = ${dp.sessionIdAttr}
        ORDER BY
          (COALESCE(attributes->>'service.name', '') = 'claude-code-jsonl-synth') ASC,
          COALESCE(last_span_at, started_at) DESC NULLS LAST
        LIMIT 1
      `);
      const resolvedTraceId =
        (resolvedResult as unknown as { rows?: Array<{ trace_id: string }> }).rows?.[0]?.trace_id ??
        (resolvedResult as unknown as Array<{ trace_id: string }>)[0]?.trace_id ??
        null;

      if (!resolvedTraceId) continue;

      // CAP P3.3: keep traces.cost_usd as the native reference total.
      // traces.model NOT updated — per-turn model now in turn_cost_facts.model.
      await tx.execute(sql`
        UPDATE traces
        SET
          cost_usd    = COALESCE(cost_usd, 0) + ${dp.valueDouble},
          cost_source = 'native_exact'
        WHERE trace_id = ${resolvedTraceId}
      `);
      touchedTraceIds.add(resolvedTraceId);

      // Back-fill the metrics row's trace_id_attr so the cost endpoint's
      // perModel + datapoints queries pick it up.
      const sessionTimeNanoStr = dp.timeUnixNano.toString();
      await tx.execute(sql`
        UPDATE metrics
        SET trace_id_attr = ${resolvedTraceId}
        WHERE metric_name = ${dp.metricName}
          AND time_unix_nano = ${sessionTimeNanoStr}::bigint
          AND attributes_hash = ${dp.attributesHash}
      `);
    } else {
      // ─── TIME-WINDOW FALLBACK ──────────────────────────────────────────────
      // No trace.id AND no session.id → match by time window using
      // spans.start_ns / spans.end_ns (bigint). Comparison MUST happen in
      // Postgres — never convert to JS Number.
      //
      // Aborted spans (end_ns IS NULL) are excluded — without this guard a
      // trace with a never-closed span would silently capture cost from
      // unrelated later traces (red-team ATTACK-2).
      //
      // LIMIT 1 on ambiguous overlap (v2 will add window-function distribution).
      // Before applying, count candidates so an operator can see when fallback
      // had to pick from N>1 traces (red-team REVIEW-5: log on overlap so the
      // v2 work has data on how often this happens).
      const timeNanoStr = dp.timeUnixNano.toString();

      const candidatesResult = await tx.execute<{ count: number }>(sql`
        SELECT COUNT(DISTINCT s.trace_id)::int AS count
        FROM spans s
        WHERE s.start_ns <= ${timeNanoStr}::bigint
          AND s.end_ns IS NOT NULL
          AND s.end_ns   >= ${timeNanoStr}::bigint
      `);
      const candidates = Number(
        (candidatesResult as unknown as { rows?: Array<{ count: number }> }).rows?.[0]?.count ??
          (candidatesResult as unknown as Array<{ count: number }>)[0]?.count ??
          0,
      );

      if (candidates === 0) {
        // No matching trace at all — the metric is recorded in the metrics
        // table but no denorm happens. Don't log per data point (noisy).
        continue;
      }
      if (candidates > 1) {
        console.warn(
          `[correlate-cost] ambiguous overlap at timeUnixNano=${timeNanoStr} — ` +
            `${candidates} candidate traces; picked LIMIT 1 (deferred to v2 window-function distribution)`,
        );
      }

      // Resolve the chosen trace_id, then UPDATE traces AND back-fill the
      // metrics row so the perModel/datapoints queries on the cost endpoint
      // (which filter by trace_id_attr) see this row too (ATTACK-5).
      const resolvedResult = await tx.execute<{ trace_id: string }>(sql`
        SELECT s.trace_id
        FROM spans s
        WHERE s.start_ns <= ${timeNanoStr}::bigint
          AND s.end_ns IS NOT NULL
          AND s.end_ns   >= ${timeNanoStr}::bigint
        ORDER BY s.start_ns DESC
        LIMIT 1
      `);
      const resolvedTraceId =
        (resolvedResult as unknown as { rows?: Array<{ trace_id: string }> }).rows?.[0]?.trace_id ??
        (resolvedResult as unknown as Array<{ trace_id: string }>)[0]?.trace_id ??
        null;

      if (!resolvedTraceId) continue;

      // CAP P3.3: keep traces.cost_usd as the native reference total.
      // traces.model NOT updated — per-turn model now in turn_cost_facts.model.
      await tx.execute(sql`
        UPDATE traces
        SET
          cost_usd    = COALESCE(cost_usd, 0) + ${dp.valueDouble},
          cost_source = 'native_exact'
        WHERE trace_id = ${resolvedTraceId}
      `);
      touchedTraceIds.add(resolvedTraceId);

      // Back-fill the metrics row's trace_id_attr so the cost endpoint's
      // perModel + datapoints queries pick it up. The metric row is uniquely
      // identified by the dedup tuple.
      await tx.execute(sql`
        UPDATE metrics
        SET trace_id_attr = ${resolvedTraceId}
        WHERE metric_name = ${dp.metricName}
          AND time_unix_nano = ${timeNanoStr}::bigint
          AND attributes_hash = ${dp.attributesHash}
      `);
    }
  }
  return touchedTraceIds;
}

/**
 * Bug #57 / M1.2 — propagate per-trace cost updates into session_segments.
 *
 * `session_segments.cost_usd` should equal SUM(traces.cost_usd) over the
 * trace_ids referenced by `segment.trace_ids_csv`. Without this, the engine
 * accumulates cost per-trace correctly (correlateCostToTraces) but the
 * dashboard's per-segment cost display stays at the per-span estimate that
 * `applySpan` accumulated from `attributes['cost.usd']` (often 0 because
 * native cost arrives via the metrics pipeline, not span attributes).
 *
 * Idempotent: each call recomputes cost from authoritative `traces.cost_usd`
 * via SUM, so re-runs converge rather than double-count.
 *
 * Substring-safe: trace_ids in CSV are comma-separated full hex strings; we
 * use `string_to_array(trace_ids_csv, ',')` for exact membership rather than
 * LIKE matching to avoid prefix collisions.
 *
 * Must be called inside the same transaction as correlateCostToTraces.
 */
export async function propagateSegmentCost(
  tx: EngineDb,
  traceIds: Iterable<string>,
): Promise<void> {
  const ids = Array.from(traceIds);
  if (ids.length === 0) return;

  // Find the unique set of segments that reference any of the touched trace_ids.
  // CSV substring search (LIKE) prefilters at the DB; JS verifies exact membership
  // to guard against trace_id prefix collisions in the CSV.
  // Drizzle + postgres-js does not bind JS arrays as Postgres TEXT[] cleanly in
  // raw `sql` templates, so we iterate per-id rather than using array overlap.
  const segmentIds = new Set<string>();
  for (const tid of ids) {
    const result = await tx.execute<{ id: string; trace_ids_csv: string | null }>(sql`
      SELECT id, trace_ids_csv
      FROM session_segments
      WHERE trace_ids_csv LIKE ${"%" + tid + "%"}
    `);
    const rows =
      (result as unknown as { rows?: Array<{ id: string; trace_ids_csv: string | null }> }).rows ??
      (result as unknown as Array<{ id: string; trace_ids_csv: string | null }>);
    for (const row of rows) {
      const csvIds = row.trace_ids_csv?.split(",") ?? [];
      if (csvIds.includes(tid)) segmentIds.add(row.id);
    }
  }

  if (segmentIds.size === 0) return;

  // Recompute cost for each affected segment as SUM over its full CSV trace set.
  // Authoritative: re-runs converge rather than double-count.
  for (const segId of segmentIds) {
    await tx.execute(sql`
      UPDATE session_segments seg
      SET
        cost_usd = COALESCE((
          SELECT SUM(t.cost_usd)
          FROM traces t
          WHERE t.trace_id = ANY(string_to_array(seg.trace_ids_csv, ','))
        ), 0),
        updated_at = NOW()
      WHERE id = ${segId}
    `);
  }
}
