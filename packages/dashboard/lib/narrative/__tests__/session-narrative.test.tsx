/**
 * Vitest JSX-element-equality test — SC-13 replacement.
 *
 * When the narrative flag is OFF, <SessionNarrative> must render
 * <SpanWaterfall> directly (no extra wrappers or session-narrative div).
 *
 * Also tests: no fetch called during render (SC-2 for the component layer).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

// ─── Mocks (set up BEFORE importing the component under test) ─────────────────

// Flag OFF
vi.mock("@/lib/feature-flags", () => ({
  useNarrativeFlag: vi.fn().mockReturnValue(false),
}));

// Mock all narrative computation to avoid side effects
vi.mock("@/lib/narrative/group-by-skill", () => ({
  groupBySkill: vi.fn().mockReturnValue([]),
}));
vi.mock("@/lib/narrative/classify-outcome", () => ({
  classifyOutcome: vi.fn().mockReturnValue({ outcome: "green", reason: "clean run" }),
}));
vi.mock("@/lib/narrative/compute-metrics", () => ({
  computeMetrics: vi.fn().mockReturnValue({
    duration: "1s",
    agentCount: 0,
    toolCallCount: 0,
    failureCount: 0,
    costTier: "—",
  }),
}));
vi.mock("@/lib/narrative/build-narrative", () => ({
  buildNarrative: vi.fn().mockReturnValue({
    sentences: [],
    isRawSession: false,
    isLive: false,
  }),
}));

// Mock SpanWaterfall — renders a recognizable sentinel div
vi.mock("@/components/waterfall/span-waterfall", () => ({
  SpanWaterfall: vi.fn().mockImplementation(() => (
    <div data-testid="span-waterfall-mock" />
  )),
}));

// ─── Component import (AFTER mocks) ──────────────────────────────────────────

import { SessionNarrative } from "@/components/waterfall/narrative/session-narrative";
import type { SpanRow } from "@/lib/traces-schema";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const mockSpans: SpanRow[] = [
  {
    spanId: "s1",
    traceId: "t1",
    parentSpanId: null,
    seq: 1,
    name: "tool.use",
    eventType: null,
    agentName: null,
    skillName: null,
    agentCostTier: null,
    taskSubject: null,
    durationMs: 500,
    startNs: 0n,
    endNs: 500_000_000n,
    attributes: null,
  },
];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("SessionNarrative — feature flag OFF (SC-13 replacement)", () => {
  it("renders SpanWaterfall directly — no session-narrative wrapper", () => {
    render(
      <SessionNarrative
        spans={mockSpans}
        traceDurationMs={500}
        traceStartNs={0n}
      />,
    );

    // SpanWaterfall sentinel should be present
    expect(screen.getByTestId("span-waterfall-mock")).toBeInTheDocument();

    // The session-narrative wrapper should NOT be present (flag is off)
    expect(screen.queryByTestId("session-narrative")).not.toBeInTheDocument();
  });
});

describe("SessionNarrative — no fetch (SC-2)", () => {
  let originalFetch: typeof globalThis.fetch;
  let fetchCallCount: number;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCallCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).fetch = () => {
      fetchCallCount++;
      return Promise.resolve(new Response());
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("does not call global.fetch during render (flag off)", () => {
    render(
      <SessionNarrative
        spans={mockSpans}
        traceDurationMs={500}
        traceStartNs={0n}
      />,
    );
    expect(fetchCallCount).toBe(0);
  });
});
