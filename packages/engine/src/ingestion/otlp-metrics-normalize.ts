/**
 * OTLP metrics normalization — converts OTLP HTTP JSON wire format for metrics
 * into flat row shapes ready for the `metrics` table.
 *
 * v1 supports Sum metric type only.
 * Gauge / Histogram / ExponentialHistogram / Summary are rejected and counted
 * in `rejectedDataPoints` per the OTLP partialSuccess response contract.
 *
 * CRITICAL: BigInt nano-times are parsed with BigInt() directly from the OTLP
 * wire string — NEVER routed through Number(bigint) / 1_000_000 (PR #45 lesson).
 */

import { createHash } from "node:crypto";
import type {
  OtlpMetricsBody,
  OtlpMetric,
  OtlpKeyValue,
} from "./otlp-normalize.js";
import { flattenOtlpAttributes } from "./otlp-normalize.js";

// ─── Normalized shape ─────────────────────────────────────────────────────────

export interface NormalizedMetricDP {
  metricName: string;
  unit: string | null;
  valueDouble: number | null;
  valueInt: bigint | null;
  timeUnixNano: bigint;
  startTimeUnixNano: bigint | null;
  serviceName: string | null;
  traceIdAttr: string | null;
  sessionIdAttr: string | null;
  model: string | null;
  attributes: Record<string, unknown>;
  attributesHash: string;
}

export interface NormalizeMetricsResult {
  datapoints: NormalizedMetricDP[];
  rejectedDataPoints: number;
}

// ─── Attribute hash ───────────────────────────────────────────────────────────

/**
 * Deterministic SHA-1 hash over canonical JSON (deeply sorted keys) of an
 * attributes object. Used for the dedup unique index on
 * (metric_name, time_unix_nano, hash).
 *
 * Recursively canonicalizes nested objects so two semantically identical
 * payloads always hash to the same value. Arrays are NOT reordered (their
 * order IS semantically meaningful in OTLP attribute lists), but their
 * elements ARE recursively canonicalized so nested objects inside arrays
 * still produce stable hashes.
 */
function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const obj = value as Record<string, unknown>;
  const sortedEntries = Object.keys(obj)
    .sort()
    .map((k) => [k, canonicalize(obj[k])] as const);
  return Object.fromEntries(sortedEntries);
}

function attributesHash(attrs: Record<string, unknown>): string {
  return createHash("sha1")
    .update(JSON.stringify(canonicalize(attrs)))
    .digest("hex");
}

// ─── BigInt nano parser ───────────────────────────────────────────────────────

/** Parse OTLP nano-time directly as BigInt — never Number(). */
function parseBigIntNano(raw: string | number | undefined): bigint | null {
  if (raw === undefined || raw === null) return null;
  // OTLP sends uint64 as string in JSON. Use BigInt() directly.
  return BigInt(String(raw));
}

// ─── Count data points in a non-Sum metric for rejected counter ───────────────

function countRejectedDPs(metric: OtlpMetric): number {
  // Gauge has the same dataPoints shape; histogram uses different fields but
  // we only need the count so attempt a best-effort parse.
  const asAny = metric as unknown as Record<string, unknown>;
  for (const field of ["gauge", "histogram", "exponentialHistogram", "summary"]) {
    const m = asAny[field] as Record<string, unknown> | undefined;
    if (m && Array.isArray(m.dataPoints)) return (m.dataPoints as unknown[]).length;
    if (m && Array.isArray(m.buckets)) return (m.buckets as unknown[]).length;
  }
  return 1; // at least 1 rejected if the metric existed but had no parseable shape
}

// ─── Public normalizer ────────────────────────────────────────────────────────

export function normalizeOtlpMetrics(body: OtlpMetricsBody): NormalizeMetricsResult {
  const datapoints: NormalizedMetricDP[] = [];
  let rejectedDataPoints = 0;

  for (const rm of body.resourceMetrics ?? []) {
    const resourceAttrs = flattenOtlpAttributes(
      (rm.resource?.attributes as OtlpKeyValue[] | undefined),
    );
    const serviceName = typeof resourceAttrs["service.name"] === "string"
      ? resourceAttrs["service.name"]
      : null;

    for (const sm of rm.scopeMetrics ?? []) {
      for (const metric of sm.metrics ?? []) {
        // v1: Sum only. Reject everything else.
        if (!metric.sum) {
          rejectedDataPoints += countRejectedDPs(metric);
          continue;
        }

        for (const dp of metric.sum.dataPoints ?? []) {
          // Flatten data-point attributes; resource attrs merged in (dp wins on conflict)
          const dpAttrs = flattenOtlpAttributes(dp.attributes);
          const mergedAttrs: Record<string, unknown> = { ...resourceAttrs, ...dpAttrs };

          // Extract well-known attributes
          const traceIdAttr =
            (typeof mergedAttrs["trace.id"] === "string" ? mergedAttrs["trace.id"] : null) ??
            (typeof mergedAttrs["trace_id"] === "string" ? mergedAttrs["trace_id"] : null);
          const sessionIdAttr =
            typeof mergedAttrs["session.id"] === "string" ? mergedAttrs["session.id"] : null;
          const model =
            (typeof mergedAttrs["gen_ai.request.model"] === "string" ? mergedAttrs["gen_ai.request.model"] : null) ??
            (typeof mergedAttrs["model"] === "string" ? mergedAttrs["model"] : null);

          // BigInt nano times — direct BigInt(), never Number()
          const timeUnixNano = parseBigIntNano(dp.timeUnixNano);
          if (timeUnixNano === null) continue; // skip malformed data points

          const startTimeUnixNano = parseBigIntNano(dp.startTimeUnixNano);

          // Value: prefer asDouble, fall back to asInt as bigint
          const valueDouble = typeof dp.asDouble === "number" ? dp.asDouble : null;
          const valueInt =
            dp.asInt !== undefined && dp.asInt !== null
              ? BigInt(String(dp.asInt))
              : null;

          datapoints.push({
            metricName: metric.name,
            unit: metric.unit ?? null,
            valueDouble,
            valueInt,
            timeUnixNano,
            startTimeUnixNano,
            serviceName,
            traceIdAttr,
            sessionIdAttr,
            model,
            attributes: mergedAttrs,
            attributesHash: attributesHash(mergedAttrs),
          });
        }
      }
    }
  }

  return { datapoints, rejectedDataPoints };
}
