/**
 * Unit tests for otlp-metrics-normalize.ts
 *
 * Coverage:
 *   - Parse Sum metric → correct NormalizedMetricDP shape
 *   - BigInt round-trip on nano times (direct BigInt, not Number)
 *   - Reject non-Sum types (Gauge, Histogram, ExponentialHistogram, Summary)
 *     — assert rejectedDataPoints count
 *   - Attribute hash determinism (same attrs in different key order → same hash)
 *   - Attribute merge (resource attrs merged with dp attrs; dp wins on conflict)
 */

import { describe, it, expect } from "vitest";
import { normalizeOtlpMetrics } from "../ingestion/otlp-metrics-normalize.js";
import type { OtlpMetricsBody } from "../ingestion/otlp-normalize.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeBody(overrides: Partial<OtlpMetricsBody> = {}): OtlpMetricsBody {
  return {
    resourceMetrics: [],
    ...overrides,
  };
}

function makeSumBody(opts: {
  metricName?: string;
  unit?: string;
  timeUnixNano: string | number;
  startTimeUnixNano?: string | number;
  asDouble?: number;
  asInt?: string | number;
  dpAttrs?: Array<{ key: string; value: { stringValue?: string; intValue?: number } }>;
  resourceAttrs?: Array<{ key: string; value: { stringValue?: string } }>;
}): OtlpMetricsBody {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: opts.resourceAttrs ?? [],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: opts.metricName ?? "claude_code.cost.usage",
                unit: opts.unit,
                sum: {
                  dataPoints: [
                    {
                      attributes: opts.dpAttrs ?? [],
                      timeUnixNano: opts.timeUnixNano,
                      startTimeUnixNano: opts.startTimeUnixNano,
                      asDouble: opts.asDouble,
                      asInt: opts.asInt,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

// ─── Parse Sum ────────────────────────────────────────────────────────────────

describe("normalizeOtlpMetrics — Sum metric parsing", () => {
  it("parses a basic Sum data point with asDouble", () => {
    const body = makeSumBody({
      metricName: "claude_code.cost.usage",
      unit: "USD",
      timeUnixNano: "1780000000000000000",
      asDouble: 0.0042,
    });

    const result = normalizeOtlpMetrics(body);

    expect(result.rejectedDataPoints).toBe(0);
    expect(result.datapoints).toHaveLength(1);

    const dp = result.datapoints[0];
    expect(dp.metricName).toBe("claude_code.cost.usage");
    expect(dp.unit).toBe("USD");
    expect(dp.valueDouble).toBeCloseTo(0.0042);
    expect(dp.valueInt).toBeNull();
  });

  it("parses asInt into bigint correctly", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000001",
      asInt: "42",
    });

    const result = normalizeOtlpMetrics(body);
    expect(result.datapoints[0].valueInt).toBe(42n);
    expect(result.datapoints[0].valueDouble).toBeNull();
  });

  it("extracts model from gen_ai.request.model attribute", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000002",
      asDouble: 0.01,
      dpAttrs: [
        { key: "gen_ai.request.model", value: { stringValue: "claude-opus-4-5" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].model).toBe("claude-opus-4-5");
  });

  it("falls back to model attribute when gen_ai.request.model absent", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000003",
      asDouble: 0.01,
      dpAttrs: [
        { key: "model", value: { stringValue: "claude-3-5-sonnet" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].model).toBe("claude-3-5-sonnet");
  });

  it("extracts trace.id attribute into traceIdAttr (fast-path field)", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000004",
      asDouble: 0.01,
      dpAttrs: [
        { key: "trace.id", value: { stringValue: "abc123" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].traceIdAttr).toBe("abc123");
  });

  it("extracts trace_id attribute into traceIdAttr (alternate key)", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000005",
      asDouble: 0.01,
      dpAttrs: [
        { key: "trace_id", value: { stringValue: "def456" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].traceIdAttr).toBe("def456");
  });

  it("extracts serviceName from resource attributes", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000006",
      asDouble: 0.01,
      resourceAttrs: [
        { key: "service.name", value: { stringValue: "claude-code" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].serviceName).toBe("claude-code");
  });

  it("handles empty resourceMetrics", () => {
    const result = normalizeOtlpMetrics(makeBody({ resourceMetrics: [] }));
    expect(result.datapoints).toHaveLength(0);
    expect(result.rejectedDataPoints).toBe(0);
  });

  it("handles startTimeUnixNano correctly", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000007",
      startTimeUnixNano: "1770000000000000000",
      asDouble: 0.01,
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].startTimeUnixNano).toBe(1770000000000000000n);
  });

  it("skips data points with undefined timeUnixNano", () => {
    const body: OtlpMetricsBody = {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "test.metric",
                  sum: {
                    dataPoints: [
                      // timeUnixNano absent (undefined) → parseBigIntNano returns null → dp skipped
                      { timeUnixNano: undefined as unknown as string, asDouble: 0.01 },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    // undefined → parseBigIntNano returns null → dp is skipped
    const result = normalizeOtlpMetrics(body);
    expect(result.datapoints).toHaveLength(0);
  });
});

// ─── BigInt round-trip ────────────────────────────────────────────────────────

describe("normalizeOtlpMetrics — BigInt nano-time round-trip", () => {
  it("preserves full uint64 precision for nanosecond timestamps", () => {
    // This value exceeds Number.MAX_SAFE_INTEGER (2^53 - 1 ≈ 9e15)
    // and would lose precision if converted through Number first.
    const nanoStr = "1780432567891234567"; // ~2026 epoch in ns
    const body = makeSumBody({ timeUnixNano: nanoStr, asDouble: 0.001 });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].timeUnixNano).toBe(BigInt(nanoStr));
    // Verify it was NOT coerced through Number (which would lose the last few digits)
    expect(datapoints[0].timeUnixNano.toString()).toBe(nanoStr);
  });

  it("handles timeUnixNano as a number (small value) without precision loss", () => {
    const body = makeSumBody({ timeUnixNano: 1000000000, asDouble: 0.001 });
    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].timeUnixNano).toBe(1000000000n);
  });

  it("REGRESSION: bigint near 2^63 does not lose precision", () => {
    // Near 2^63 (max signed bigint) — ~2262 CE in nanoseconds
    const nanoStr = "9223372036854775000";
    const body = makeSumBody({ timeUnixNano: nanoStr, asDouble: 0.001 });
    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].timeUnixNano.toString()).toBe(nanoStr);
    // Number(nanoStr) would give 9223372036854775808 (rounded up by float)
    expect(Number(nanoStr) !== Number(datapoints[0].timeUnixNano.toString())).toBe(false);
    // The real assertion: bigint toString is exact
    expect(datapoints[0].timeUnixNano.toString()).toBe(nanoStr);
  });
});

// ─── Reject non-Sum types ─────────────────────────────────────────────────────

describe("normalizeOtlpMetrics — non-Sum rejection", () => {
  function makeNonSumBody(type: "gauge" | "histogram" | "exponentialHistogram" | "summary", dpCount: number): OtlpMetricsBody {
    const dataPoints = Array.from({ length: dpCount }, (_, i) => ({
      timeUnixNano: String(1780000000000000000 + i),
      asDouble: 0.001,
    }));
    return {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: `test.${type}`,
                  [type]: { dataPoints },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  it("rejects Gauge metric — no datapoints inserted, rejectedDataPoints = dpCount", () => {
    const result = normalizeOtlpMetrics(makeNonSumBody("gauge", 3));
    expect(result.datapoints).toHaveLength(0);
    expect(result.rejectedDataPoints).toBe(3);
  });

  it("rejects Histogram metric", () => {
    const result = normalizeOtlpMetrics(makeNonSumBody("histogram", 5));
    expect(result.datapoints).toHaveLength(0);
    expect(result.rejectedDataPoints).toBe(5);
  });

  it("rejects ExponentialHistogram metric", () => {
    const result = normalizeOtlpMetrics(makeNonSumBody("exponentialHistogram", 2));
    expect(result.datapoints).toHaveLength(0);
    expect(result.rejectedDataPoints).toBe(2);
  });

  it("rejects Summary metric", () => {
    const result = normalizeOtlpMetrics(makeNonSumBody("summary", 1));
    expect(result.datapoints).toHaveLength(0);
    expect(result.rejectedDataPoints).toBe(1);
  });

  it("counts Sum + non-Sum DPs separately in mixed batch", () => {
    const body: OtlpMetricsBody = {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                // 2 Sum data points (accepted)
                {
                  name: "claude_code.cost.usage",
                  sum: {
                    dataPoints: [
                      { timeUnixNano: "1780000000000000010", asDouble: 0.01 },
                      { timeUnixNano: "1780000000000000011", asDouble: 0.02 },
                    ],
                  },
                },
                // 3 Gauge data points (rejected)
                {
                  name: "some.gauge",
                  gauge: {
                    dataPoints: [
                      { timeUnixNano: "1780000000000000012", asDouble: 1.0 },
                      { timeUnixNano: "1780000000000000013", asDouble: 2.0 },
                      { timeUnixNano: "1780000000000000014", asDouble: 3.0 },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const result = normalizeOtlpMetrics(body);
    expect(result.datapoints).toHaveLength(2);
    expect(result.rejectedDataPoints).toBe(3);
  });
});

// ─── Attribute hash determinism ───────────────────────────────────────────────

describe("normalizeOtlpMetrics — attribute hash determinism", () => {
  it("produces the same hash for same attrs in different key order", () => {
    const bodyA = makeSumBody({
      timeUnixNano: "1780000000000000020",
      asDouble: 0.01,
      dpAttrs: [
        { key: "model", value: { stringValue: "claude-opus" } },
        { key: "trace.id", value: { stringValue: "trace-abc" } },
      ],
    });

    const bodyB = makeSumBody({
      timeUnixNano: "1780000000000000020",
      asDouble: 0.01,
      dpAttrs: [
        { key: "trace.id", value: { stringValue: "trace-abc" } },
        { key: "model", value: { stringValue: "claude-opus" } },
      ],
    });

    const resultA = normalizeOtlpMetrics(bodyA);
    const resultB = normalizeOtlpMetrics(bodyB);

    expect(resultA.datapoints[0].attributesHash).toBe(resultB.datapoints[0].attributesHash);
  });

  it("produces different hashes for different attrs", () => {
    const bodyA = makeSumBody({
      timeUnixNano: "1780000000000000030",
      asDouble: 0.01,
      dpAttrs: [{ key: "model", value: { stringValue: "claude-opus" } }],
    });

    const bodyB = makeSumBody({
      timeUnixNano: "1780000000000000030",
      asDouble: 0.01,
      dpAttrs: [{ key: "model", value: { stringValue: "claude-sonnet" } }],
    });

    const resultA = normalizeOtlpMetrics(bodyA);
    const resultB = normalizeOtlpMetrics(bodyB);

    expect(resultA.datapoints[0].attributesHash).not.toBe(resultB.datapoints[0].attributesHash);
  });

  it("hash is a non-empty string (SHA-1 hex = 40 chars)", () => {
    const body = makeSumBody({ timeUnixNano: "1780000000000000040", asDouble: 0.01 });
    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].attributesHash).toHaveLength(40);
    expect(datapoints[0].attributesHash).toMatch(/^[0-9a-f]{40}$/);
  });
});

// ─── Attribute merge: resource + dp ──────────────────────────────────────────

describe("normalizeOtlpMetrics — attribute merge", () => {
  it("merges resource attrs into dp attrs (resource values present in result)", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000050",
      asDouble: 0.01,
      resourceAttrs: [
        { key: "service.name", value: { stringValue: "claude-code" } },
        { key: "project.cwd", value: { stringValue: "/home/user/project" } },
      ],
      dpAttrs: [
        { key: "model", value: { stringValue: "claude-opus" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    const attrs = datapoints[0].attributes;

    expect(attrs["service.name"]).toBe("claude-code");
    expect(attrs["project.cwd"]).toBe("/home/user/project");
    expect(attrs["model"]).toBe("claude-opus");
  });

  it("dp attrs win over resource attrs on conflict", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000051",
      asDouble: 0.01,
      resourceAttrs: [
        { key: "model", value: { stringValue: "resource-model" } },
      ],
      dpAttrs: [
        { key: "model", value: { stringValue: "dp-model" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].model).toBe("dp-model");
    expect(datapoints[0].attributes["model"]).toBe("dp-model");
  });

  it("service.name extracted to serviceName from merged attrs", () => {
    const body = makeSumBody({
      timeUnixNano: "1780000000000000052",
      asDouble: 0.01,
      resourceAttrs: [
        { key: "service.name", value: { stringValue: "my-service" } },
      ],
    });

    const { datapoints } = normalizeOtlpMetrics(body);
    expect(datapoints[0].serviceName).toBe("my-service");
  });
});
