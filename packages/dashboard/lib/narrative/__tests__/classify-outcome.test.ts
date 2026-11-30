import { describe, it, expect, vi } from "vitest";
import { classifyOutcome } from "../classify-outcome";
import type { SpanRow } from "@/lib/traces-schema";

function makeSpan(overrides: Partial<SpanRow> = {}): SpanRow {
  return {
    spanId: "test-span",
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

describe("classifyOutcome", () => {
  it("returns red for empty spans", () => {
    const result = classifyOutcome([]);
    expect(result.outcome).toBe("red");
    expect(result.reason).toBe("no spans");
  });

  it("returns green when no failures and session has ended (session.end span)", () => {
    const spans = [
      makeSpan({ name: "tool.use", attributes: { "tool.success": true } }),
      makeSpan({ name: "session.end", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("green");
    expect(result.reason).toBe("clean run");
  });

  it("returns green when no failures and no session.end (non-live old span)", () => {
    // Span ended long ago (more than 60s before now)
    const oldEndNs = BigInt(Date.now() - 120_000) * 1_000_000n;
    const spans = [
      makeSpan({
        name: "tool.use",
        attributes: { "tool.success": true },
        endNs: oldEndNs,
      }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("green");
  });

  it("returns yellow when session.end present AND failures exist", () => {
    const spans = [
      makeSpan({
        name: "tool.fail",
        attributes: { "tool.success": false, error: "broke" },
      }),
      makeSpan({ name: "session.end", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("yellow");
    expect(result.reason).toContain("tool failure");
  });

  it("returns red when failures but no session.end", () => {
    const oldEndNs = BigInt(Date.now() - 120_000) * 1_000_000n;
    const spans = [
      makeSpan({
        name: "tool.fail",
        attributes: { "tool.success": false, error: "broke" },
        endNs: oldEndNs,
      }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("red");
    expect(result.reason).toContain("crashed");
  });

  it("returns running when last span within 60s of now and no session.end", () => {
    // endNs is 10 seconds before "now"
    const nowMs = Date.now();
    const recentEndNs = BigInt(nowMs - 10_000) * 1_000_000n;
    const spans = [
      makeSpan({
        name: "tool.use",
        attributes: { "tool.success": true },
        endNs: recentEndNs,
      }),
    ];
    const result = classifyOutcome(spans, nowMs);
    expect(result.outcome).toBe("running");
    expect(result.reason).toBe("session in progress");
  });

  it("counts permission.denied spans as failures", () => {
    const spans = [
      makeSpan({
        name: "permission.denied",
        attributes: {},
      }),
      makeSpan({ name: "session.end", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("yellow");
    expect(result.reason).toContain("permission denial");
  });

  it("detects session.end by eventType column", () => {
    const spans = [
      makeSpan({ name: "tool.use" }),
      makeSpan({ name: "session_end_span", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    // clean (no failures) + session.end present
    expect(result.outcome).toBe("green");
  });

  it("detects session.end by span name", () => {
    const spans = [
      makeSpan({ name: "tool.use" }),
      makeSpan({ name: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("green");
  });

  it("uses provided nowMs for running check (mocked time)", () => {
    const fakeNow = 1_700_000_100_000; // arbitrary ms
    const recentEndNs = BigInt(fakeNow - 5_000) * 1_000_000n;
    const spans = [makeSpan({ endNs: recentEndNs })];
    const result = classifyOutcome(spans, fakeNow);
    expect(result.outcome).toBe("running");
  });

  // Regression — red team ATTACK-1: spans matching both "tool-err" category
  // AND the "permission.denied" name pattern must not double-count when
  // computing failures. A single such span should keep outcome at green
  // (since one failure on its own + session.end gives yellow, never red).
  it("does not double-count permission.denied span that is also tool-err", () => {
    const spans = [
      makeSpan({
        spanId: "ambiguous",
        name: "tool.bash.permission.denied",
        attributes: { "tool.success": false },
      }),
      makeSpan({ spanId: "end", name: "session.end", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("yellow");
    // Reason mentions exactly 1 failure, not 2.
    expect(result.reason).toContain("1 tool failure");
    expect(result.reason).toContain("0 permission denial");
  });

  it("returns correct plural/singular in yellow reason", () => {
    const spans = [
      makeSpan({
        name: "tool.fail",
        attributes: { "tool.success": false, error: "err" },
      }),
      makeSpan({
        name: "tool.fail",
        attributes: { "tool.success": false, error: "err" },
      }),
      makeSpan({ name: "session.end", eventType: "session.end" }),
    ];
    const result = classifyOutcome(spans, Date.now());
    expect(result.outcome).toBe("yellow");
    expect(result.reason).toContain("2 tool failures");
  });
});
