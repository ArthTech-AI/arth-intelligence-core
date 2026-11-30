import { describe, it, expect } from "vitest";
import { classifyTraceOutcome, isTerminalSpan } from "../finalize/classify-trace-outcome.js";
import type { SpanRow } from "../state/schema.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

type PartialSpan = Partial<SpanRow>;

function makeSpan(overrides: Partial<SpanRow>): PartialSpan {
  return {
    spanId: crypto.randomUUID(),
    traceId: "test-trace-id",
    name: "tool.use",
    startNs: 1_000_000_000n,
    endNs: 2_000_000_000n,
    attributes: {},
    ...overrides,
  };
}

function makeStopSpan(overrides: Partial<SpanRow> = {}): PartialSpan {
  return makeSpan({ name: "session.end", eventType: "session.end", ...overrides });
}

function makeErrorSpan(overrides: Partial<SpanRow> = {}): PartialSpan {
  return makeSpan({
    name: "tool.bash.fail",
    attributes: { "_status_code": "ERROR", "error": "exit code 1" },
    ...overrides,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("classifyTraceOutcome", () => {
  it("returns completed with errorCount=0 for a clean trace (Stop span, no errors)", () => {
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read" }),
      makeSpan({ name: "tool.write" }),
      makeStopSpan(),
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("completed");
    expect(result.errorCount).toBe(0);
  });

  it("returns completed with errorCount=3 when Stop span present but 3 inner tool errors (user recovered)", () => {
    // This is the key user-reported nuance: inner errors ≠ top-level failure
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read" }),
      makeErrorSpan(),          // inner error 1
      makeErrorSpan(),          // inner error 2
      makeErrorSpan(),          // inner error 3
      makeSpan({ name: "tool.write" }),
      makeStopSpan(),           // clean terminal span
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("completed");
    expect(result.errorCount).toBe(3);
  });

  it("returns errored when the terminal Stop span itself has status=ERROR", () => {
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read" }),
      makeStopSpan({
        name: "session.end",
        attributes: { "_status_code": "ERROR", "_status_message": "fatal crash" },
      }),
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("errored");
    expect(result.errorCount).toBeGreaterThanOrEqual(1);
  });

  it("returns errored with errorCount>=1 when terminal span is a session.response with ERROR status", () => {
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.bash" }),
      makeSpan({
        name: "session.response",
        eventType: "session.response",
        attributes: { "_status_code": "ERROR" },
      }),
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("errored");
    expect(result.errorCount).toBeGreaterThanOrEqual(1);
  });

  it("returns abandoned when there is no Stop span (user closed mid-flight)", () => {
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read" }),
      makeSpan({ name: "tool.write" }),
      // No session.end / session.response / Stop
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("abandoned");
  });

  it("returns abandoned with correct errorCount when no Stop span and inner errors exist", () => {
    const spans: PartialSpan[] = [
      makeErrorSpan(),
      makeErrorSpan(),
      makeSpan({ name: "tool.read" }),
      // No terminal span
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("abandoned");
    expect(result.errorCount).toBe(2);
  });

  it("does NOT finalize if there is no Stop span and activity is recent — caller bails (no Stop = abandoned)", () => {
    // The contract: classifyTraceOutcome always returns 'abandoned' when no Stop span.
    // The caller (server.ts) only calls the finalizer when a terminal span is newly inserted.
    // This test verifies recent-activity traces without a Stop span return abandoned
    // (so the server's terminal-span guard is what prevents premature finalization).
    const recentNs = BigInt(Date.now()) * 1_000_000n;
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read", endNs: recentNs }),
    ];

    const result = classifyTraceOutcome(spans);

    // classifyTraceOutcome itself returns 'abandoned'; the server-level guard
    // prevents calling it on traces without a terminal span entirely.
    expect(result.outcome).toBe("abandoned");
  });

  it("recognises 'Stop' as a terminal span name (non-session.end variant)", () => {
    const spans: PartialSpan[] = [
      makeSpan({ name: "tool.read" }),
      makeSpan({ name: "Stop" }),    // Claude Code Stop event
    ];

    const result = classifyTraceOutcome(spans);

    expect(result.outcome).toBe("completed");
    expect(result.errorCount).toBe(0);
  });

  it("handles empty span list — returns abandoned with errorCount=0", () => {
    const result = classifyTraceOutcome([]);

    expect(result.outcome).toBe("abandoned");
    expect(result.errorCount).toBe(0);
  });

  it("picks the latest terminal span when multiple are present (deduplication safety)", () => {
    // Re-delivery / retry can produce duplicate terminal spans; we should not
    // mark as errored unless the latest one errors.
    const spans: PartialSpan[] = [
      makeStopSpan({
        endNs: 1_000_000_000n,
        attributes: { "_status_code": "ERROR" }, // older terminal, errored
      }),
      makeStopSpan({
        endNs: 2_000_000_000n,
        attributes: {}, // newer terminal, clean
      }),
    ];

    const result = classifyTraceOutcome(spans);

    // Latest (endNs=2e9) is clean → completed
    expect(result.outcome).toBe("completed");
  });
});


describe("observational hook evidence", () => {
  it.each([true, "true"])("does not classify an observed Stop as success or abandonment (%s)", (flag) => {
    const span = makeStopSpan({ attributes: { "arth.observe_only": flag, "_status_code": "ERROR" } });
    expect(isTerminalSpan(span)).toBe(false);
    expect(classifyTraceOutcome([span])).toEqual({ outcome: null, errorCount: 0 });
  });
  it("preserves measured terminal evidence when mixed with observations", () => {
    expect(classifyTraceOutcome([
      makeStopSpan(),
      makeErrorSpan({ attributes: { "arth.observe_only": true, "_status_code": "ERROR" } }),
    ])).toEqual({ outcome: "completed", errorCount: 0 });
  });
});
