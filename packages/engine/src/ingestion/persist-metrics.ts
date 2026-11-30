/**
 * persistOtlpMetrics — normalize + persist an OTLP metrics body, then denormalize
 * cost into traces and roll it up into session_segments. Mirrors the engine
 * server's /v1/metrics handler so the dashboard cloud-OTLP metrics route can land
 * native `claude_code.cost.usage` for cloud runs (native-first cost).
 *
 * Idempotent: ON CONFLICT DO NOTHING on the metrics dedup index, and cost
 * correlation runs ONLY over rows actually inserted this call (a retry must not
 * double-count cost — red-team ATTACK-1).
 *
 * NOTE: server.ts has an equivalent inline block today; this is the extracted
 * shared form. Unify server.ts onto this in a follow-up (server.ts is currently
 * entangled with unrelated in-flight work).
 */

import { randomUUID } from "node:crypto";
import { metrics } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { normalizeOtlpMetrics } from "./otlp-metrics-normalize.js";
import type { OtlpMetricsBody } from "./otlp-normalize.js";
import { correlateCostToTraces, propagateSegmentCost } from "./correlate-cost.js";

export interface PersistMetricsResult {
  inserted: number;
  rejected: number;
}

export async function persistOtlpMetrics(
  db: EngineDb,
  body: OtlpMetricsBody
): Promise<PersistMetricsResult> {
  const normalized = normalizeOtlpMetrics(body);
  if (normalized.datapoints.length === 0) {
    return { inserted: 0, rejected: normalized.rejectedDataPoints };
  }

  let inserted = 0;
  await db.transaction(async (tx) => {
    const insertedRows = await tx
      .insert(metrics)
      .values(
        normalized.datapoints.map((dp) => ({
          id: randomUUID(),
          metricName: dp.metricName,
          unit: dp.unit,
          valueDouble: dp.valueDouble,
          valueInt: dp.valueInt,
          timeUnixNano: dp.timeUnixNano,
          startTimeUnixNano: dp.startTimeUnixNano,
          serviceName: dp.serviceName,
          traceIdAttr: dp.traceIdAttr,
          sessionIdAttr: dp.sessionIdAttr,
          model: dp.model,
          attributes: dp.attributes,
          attributesHash: dp.attributesHash,
          ingestedAt: new Date(),
        }))
      )
      .onConflictDoNothing()
      .returning({
        metricName: metrics.metricName,
        timeUnixNano: metrics.timeUnixNano,
        attributesHash: metrics.attributesHash,
      });

    const insertedKeys = new Set(
      insertedRows.map((r) => `${r.metricName}|${String(r.timeUnixNano)}|${r.attributesHash}`)
    );
    const newDatapoints = normalized.datapoints.filter((dp) =>
      insertedKeys.has(`${dp.metricName}|${dp.timeUnixNano.toString()}|${dp.attributesHash}`)
    );
    inserted = newDatapoints.length;
    // A2 — warn once per call when duplicates were silently skipped.
    // Helps detect accidental double-delivery without letting it corrupt cost totals.
    const filtered = normalized.datapoints.length - newDatapoints.length;
    if (filtered > 0) {
      console.warn(`[persist-metrics] ${filtered} duplicate datapoint(s) skipped (idempotency guard)`);
    }

    if (newDatapoints.length > 0) {
      const touchedTraceIds = await correlateCostToTraces(tx as unknown as EngineDb, newDatapoints);
      if (touchedTraceIds.size > 0) {
        await propagateSegmentCost(tx as unknown as EngineDb, touchedTraceIds);
      }
    }
  });

  return { inserted, rejected: normalized.rejectedDataPoints };
}
