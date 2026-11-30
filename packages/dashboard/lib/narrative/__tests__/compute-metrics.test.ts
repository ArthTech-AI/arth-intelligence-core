import { describe, it, expect } from "vitest";
// compute-metrics now inlines formatDuration — no DB imports to mock
import { computeMetrics } from "../compute-metrics";
import type { SpanRow } from "@/lib/traces-schema";

function makeSpan(overrides: Partial<SpanRow> = {}): SpanRow {
  return {
    spanId: "s1",
    traceId: "trace-test",
    parentSpanId: null,
    seq: 1,
    name: "tool.use",
    eventType: null,
    agentName: null,
    skillName: null,
    agentCostTier: null,
    taskSubject: null,
    durationMs: 1000,
    startNs: 1_700_000_000_000_000_000n,
    endNs: 1_700_000_001_000_000_000n,
    attributes: null,
    ...overrides,
  };
}

describe("computeMetrics", () => {
  it("returns defaults for empty spans", () => {
    const m = computeMetrics([], 0);
    expect(m.agentCount).toBe(0);
    expect(m.toolCallCount).toBe(0);
    expect(m.failureCount).toBe(0);
    expect(m.costTier).toBe("—");
  });

  it("computes duration from traceDurationMs via formatDuration", () => {
    const m = computeMetrics([], 90000); // 1m 30s
    expect(m.duration).toBe("1m 30s");
  });

  it("counts distinct agent names", () => {
    const spans = [
      makeSpan({ agentName: "claude-code" }),
      makeSpan({ spanId: "s2", agentName: "claude-code" }),
      makeSpan({ spanId: "s3", agentName: "codex" }),
      makeSpan({ spanId: "s4", agentName: null }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.agentCount).toBe(2); // null excluded
  });

  it("counts tool spans (tool + tool-err)", () => {
    const spans = [
      makeSpan({ name: "tool.use", attributes: { "tool.success": true } }),
      makeSpan({ spanId: "s2", name: "tool.fail", attributes: { "tool.success": false, error: "err" } }),
      makeSpan({ spanId: "s3", name: "agent.start" }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.toolCallCount).toBe(2);
  });

  it("counts tool-err as both tool calls and failures", () => {
    const spans = [
      makeSpan({ name: "tool.fail", attributes: { "tool.success": false, error: "err" } }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.toolCallCount).toBe(1);
    expect(m.failureCount).toBe(1);
  });

  it("counts permission.denied spans as failures", () => {
    const spans = [
      makeSpan({ name: "permission.denied" }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.failureCount).toBe(1);
  });

  it("picks highest cost tier (low < medium < high)", () => {
    const spans = [
      makeSpan({ agentCostTier: "low" }),
      makeSpan({ spanId: "s2", agentCostTier: "high" }),
      makeSpan({ spanId: "s3", agentCostTier: "medium" }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.costTier).toBe("high");
  });

  it("shows — when no agentCostTier is set", () => {
    const spans = [makeSpan({ agentCostTier: null })];
    const m = computeMetrics(spans, 0);
    expect(m.costTier).toBe("—");
  });

  it("handles case-insensitive tier values", () => {
    const spans = [
      makeSpan({ agentCostTier: "LOW" }),
      makeSpan({ spanId: "s2", agentCostTier: "HIGH" }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.costTier).toBe("HIGH");
  });

  // Regression — red team ATTACK-1: a span whose name contains
  // "permission.denied" AND categorizes as "tool-err" must be counted as ONE
  // failure, not two. Without the else-if guard, both branches fire.
  it("does not double-count a tool span that also matches permission.denied", () => {
    const spans = [
      makeSpan({
        spanId: "double",
        name: "tool.bash.permission.denied",
        attributes: { "tool.success": false },
      }),
    ];
    const m = computeMetrics(spans, 0);
    expect(m.failureCount).toBe(1);
  });
});
