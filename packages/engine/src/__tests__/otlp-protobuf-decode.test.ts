/**
 * Unit tests for OTLP protobuf decoding (no DB required).
 *
 * Proves wire-shape parity: a protobuf-encoded ExportTraceServiceRequest /
 * ExportMetricsServiceRequest, decoded by otlp-protobuf.ts, normalizes to the
 * EXACT same result as the equivalent OTLP/JSON body — hex ids, string nanos,
 * numeric enums, flattened attributes, and (for metrics) identical
 * attributesHash values.
 */

import { describe, it, expect } from "vitest";
import {
  decodeTraceExportRequest,
  decodeMetricsExportRequest,
  traceRequestType,
  metricsRequestType,
} from "../ingestion/otlp-protobuf.js";
import { normalizeOtlpBody } from "../ingestion/otlp-normalize.js";
import type { OtlpBody, OtlpMetricsBody } from "../ingestion/otlp-normalize.js";
import { normalizeOtlpMetrics } from "../ingestion/otlp-metrics-normalize.js";

// ─── Fixed ids (hex = what OTLP/JSON carries; bytes = what protobuf carries) ──

const TRACE_ID_HEX = "0af7651916cd43dd8448eb211c80319c"; // 16 bytes
const SPAN_ID_1_HEX = "b7ad6b7169203331"; // 8 bytes
const SPAN_ID_2_HEX = "00f067aa0ba902b7";

const START_NANOS = "1700000000000000000";
const END_NANOS = "1700000000500000000";

// ─── Trace payloads: OTLP/JSON shape vs protobuf message object ──────────────

/** The OTLP/JSON body a JSON exporter would POST. */
function makeJsonTraceBody(): OtlpBody {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-memory" } },
            { key: "session.id", value: { stringValue: "pb-session-1" } },
            { key: "project.cwd", value: { stringValue: "/home/u/memproj" } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: TRACE_ID_HEX,
                spanId: SPAN_ID_1_HEX,
                name: "memory.extract",
                startTimeUnixNano: START_NANOS,
                endTimeUnixNano: END_NANOS,
                attributes: [
                  { key: "event.type", value: { stringValue: "SessionStart" } },
                  { key: "retry.count", value: { intValue: "42" } },
                  { key: "cache.hit", value: { boolValue: true } },
                  { key: "score", value: { doubleValue: 0.75 } },
                  {
                    key: "tags",
                    value: {
                      arrayValue: {
                        values: [{ stringValue: "a" }, { intValue: "7" }],
                      },
                    },
                  },
                  {
                    key: "meta",
                    value: {
                      kvlistValue: {
                        values: [{ key: "k", value: { stringValue: "v" } }],
                      },
                    },
                  },
                ],
                status: { code: 1 },
              },
              {
                traceId: TRACE_ID_HEX,
                spanId: SPAN_ID_2_HEX,
                parentSpanId: SPAN_ID_1_HEX,
                name: "memory.persist",
                startTimeUnixNano: START_NANOS,
                endTimeUnixNano: END_NANOS,
                attributes: [
                  { key: "agent.name", value: { stringValue: "distiller" } },
                ],
                status: { code: 2, message: "boom" },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * The same request as a protobufjs message object: byte fields as Buffers
 * (what the wire carries), everything else identical.
 */
function makeProtobufTraceObject(): Record<string, unknown> {
  const json = makeJsonTraceBody() as unknown as {
    resourceSpans: Array<{
      scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
    }>;
  };
  for (const rs of json.resourceSpans) {
    for (const ss of rs.scopeSpans) {
      for (const span of ss.spans) {
        span["traceId"] = Buffer.from(span["traceId"] as string, "hex");
        span["spanId"] = Buffer.from(span["spanId"] as string, "hex");
        if (span["parentSpanId"] !== undefined) {
          span["parentSpanId"] = Buffer.from(span["parentSpanId"] as string, "hex");
        }
      }
    }
  }
  return json as unknown as Record<string, unknown>;
}

function encodeTraceRequest(obj: Record<string, unknown>): Uint8Array {
  // No verify(): protobufjs verify rejects string-typed int64s, but
  // fromObject coerces them (Long.fromValue) — same as real exporters.
  return traceRequestType.encode(traceRequestType.fromObject(obj)).finish();
}

// ─── Metrics payloads ─────────────────────────────────────────────────────────

function makeJsonMetricsBody(): OtlpMetricsBody {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-memory" } },
          ],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: "claude_code.cost.usage",
                unit: "USD",
                sum: {
                  dataPoints: [
                    {
                      attributes: [
                        { key: "trace.id", value: { stringValue: TRACE_ID_HEX } },
                        { key: "gen_ai.request.model", value: { stringValue: "claude-sonnet-4-5" } },
                      ],
                      startTimeUnixNano: START_NANOS,
                      timeUnixNano: END_NANOS,
                      asDouble: 0.0123,
                    },
                    {
                      attributes: [
                        { key: "trace.id", value: { stringValue: TRACE_ID_HEX } },
                      ],
                      timeUnixNano: END_NANOS,
                      asInt: "7",
                    },
                  ],
                  aggregationTemporality: 1,
                  isMonotonic: true,
                },
              },
              {
                name: "some.gauge",
                gauge: {
                  dataPoints: [{ timeUnixNano: END_NANOS, asDouble: 1 }],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function encodeMetricsRequest(obj: Record<string, unknown>): Uint8Array {
  return metricsRequestType.encode(metricsRequestType.fromObject(obj)).finish();
}

// ─── Traces ───────────────────────────────────────────────────────────────────

describe("decodeTraceExportRequest", () => {
  it("decodes to the OTLP/JSON wire shape (hex ids, string nanos, numeric enums)", () => {
    const decoded = decodeTraceExportRequest(encodeTraceRequest(makeProtobufTraceObject()));

    const spans = decoded.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    expect(spans).toHaveLength(2);

    const [first, second] = spans;
    expect(first.traceId).toBe(TRACE_ID_HEX);
    expect(first.spanId).toBe(SPAN_ID_1_HEX);
    expect(first.parentSpanId).toBeUndefined(); // root span: no parent injected
    expect(first.startTimeUnixNano).toBe(START_NANOS); // uint64 → decimal string
    expect(first.status?.code).toBe(1); // enum stays numeric

    expect(second.parentSpanId).toBe(SPAN_ID_1_HEX);
    expect(second.status?.code).toBe(2);
    expect(second.status?.message).toBe("boom");
  });

  it("normalizes identically to the equivalent OTLP/JSON body", () => {
    const fromProtobuf = normalizeOtlpBody(
      decodeTraceExportRequest(encodeTraceRequest(makeProtobufTraceObject())),
    );
    const fromJson = normalizeOtlpBody(makeJsonTraceBody());

    expect(fromProtobuf.spans).toEqual(fromJson.spans);
    expect(fromProtobuf.traces).toEqual(fromJson.traces);
  });

  it("throws on malformed protobuf bytes", () => {
    expect(() => decodeTraceExportRequest(new Uint8Array([0xff, 0xff, 0xff]))).toThrow();
  });
});

// ─── Metrics ──────────────────────────────────────────────────────────────────

describe("decodeMetricsExportRequest", () => {
  it("normalizes identically to the equivalent OTLP/JSON body (incl. attributesHash)", () => {
    const fromProtobuf = normalizeOtlpMetrics(
      decodeMetricsExportRequest(
        encodeMetricsRequest(makeJsonMetricsBody() as unknown as Record<string, unknown>),
      ),
    );
    const fromJson = normalizeOtlpMetrics(makeJsonMetricsBody());

    expect(fromProtobuf.datapoints).toEqual(fromJson.datapoints);
    expect(fromProtobuf.rejectedDataPoints).toBe(fromJson.rejectedDataPoints);
    expect(fromProtobuf.rejectedDataPoints).toBe(1); // the gauge datapoint

    // Spot-check the BigInt / value plumbing survived the binary round trip
    const dp = fromProtobuf.datapoints[0];
    expect(dp.timeUnixNano).toBe(BigInt(END_NANOS));
    expect(dp.startTimeUnixNano).toBe(BigInt(START_NANOS));
    expect(dp.valueDouble).toBe(0.0123);
    expect(dp.traceIdAttr).toBe(TRACE_ID_HEX);
    expect(dp.model).toBe("claude-sonnet-4-5");
    expect(fromProtobuf.datapoints[1].valueInt).toBe(7n);
  });

  it("throws on malformed protobuf bytes", () => {
    expect(() => decodeMetricsExportRequest(new Uint8Array([0xff, 0xff, 0xff]))).toThrow();
  });
});
