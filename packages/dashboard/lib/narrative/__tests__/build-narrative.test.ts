import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock DB-heavy imports
vi.mock("@/lib/queries-traces", () => ({
  formatDuration: (ms: number | null) => {
    if (!ms) return "—";
    if (ms < 1000) return `${ms}ms`;
    const secs = ms / 1000;
    if (secs < 60) return `${secs.toFixed(1)}s`;
    const mins = Math.floor(secs / 60);
    const rem = (secs % 60).toFixed(0);
    return `${mins}m ${rem}s`;
  },
  formatCost: () => "—",
  formatTimestamp: () => "—",
}));

import { buildNarrative } from "../build-narrative";
import { groupBySkill } from "../group-by-skill";
import { classifyOutcome } from "../classify-outcome";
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
    agentName: "claude-code",
    skillName: null,
    agentCostTier: null,
    taskSubject: null,
    durationMs: 1000,
    startNs: 0n,
    endNs: 1_000_000_000n,
    attributes: null,
    ...overrides,
  };
}

describe("buildNarrative", () => {
  it("returns 'no spans' sentence for empty input", () => {
    const result = buildNarrative([], [], { outcome: "red", reason: "no spans" }, {
      duration: "—",
      agentCount: 0,
      toolCallCount: 0,
      failureCount: 0,
      costTier: "—",
    });
    expect(result.sentences).toHaveLength(1);
    expect(result.sentences[0]).toContain("No spans");
    expect(result.isRawSession).toBe(true);
  });

  it("returns raw session fallback when no skill.name spans", () => {
    const spans = [makeSpan({ name: "tool.use", attributes: null })];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    expect(result.isRawSession).toBe(true);
    expect(result.sentences.some((s) => s.includes("Raw session"))).toBe(true);
    expect(result.sentences.some((s) => s.includes("No toolkit skill"))).toBe(true);
  });

  it("includes user prompt sentence when user.prompt_teaser is present", () => {
    const spans = [
      makeSpan({
        name: "user.prompt",
        attributes: { "skill.name": "pr", "user.prompt_teaser": "Fix the login bug" },
      }),
      makeSpan({
        spanId: "s2",
        name: "tool.use",
        attributes: { "skill.name": "pr", "tool.success": true },
      }),
      makeSpan({
        spanId: "s3",
        name: "session.end",
        eventType: "session.end",
        attributes: { "skill.name": "pr" },
      }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);

    expect(result.isRawSession).toBe(false);
    const hasPrompt = result.sentences.some((s) => s.includes("Fix the login bug"));
    expect(hasPrompt).toBe(true);
  });

  it("falls back to user.prompt_full when teaser is absent", () => {
    const spans = [
      makeSpan({
        name: "user.prompt",
        attributes: {
          "skill.name": "pr",
          "user.prompt_full": "Full prompt text that is longer than 80 characters in total length",
        },
      }),
      makeSpan({ spanId: "s2", name: "session.end", eventType: "session.end", attributes: {} }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    const hasFullPrompt = result.sentences.some((s) => s.includes("Full prompt text"));
    expect(hasFullPrompt).toBe(true);
  });

  it("truncates prompt to 80 chars with ellipsis", () => {
    const longPrompt = "A".repeat(100);
    const spans = [
      makeSpan({
        name: "user.prompt",
        attributes: { "skill.name": "pr", "user.prompt_teaser": longPrompt },
      }),
      makeSpan({ spanId: "s2", name: "session.end", eventType: "session.end", attributes: {} }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    const promptSentence = result.sentences.find((s) => s.includes("User asked:")) ?? "";
    // Should be truncated with ellipsis
    expect(promptSentence).toContain("…");
  });

  it("includes skill names in sentence 2", () => {
    const spans = [
      makeSpan({
        spanId: "s1",
        name: "agent.start",
        attributes: { "skill.name": "planning" },
        startNs: 0n,
        endNs: 1_000_000_000n,
      }),
      makeSpan({
        spanId: "s2",
        name: "agent.start",
        attributes: { "skill.name": "implement" },
        startNs: 2_000_000_000n,
        endNs: 3_000_000_000n,
      }),
      makeSpan({ spanId: "s3", name: "session.end", eventType: "session.end", attributes: {} }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 10000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    const skillSentence = result.sentences.find((s) => s.includes("planning") || s.includes("implement")) ?? "";
    expect(skillSentence).toContain("planning");
    expect(skillSentence).toContain("implement");
  });

  it("always includes a completion sentence", () => {
    const spans = [
      makeSpan({ name: "tool.use", attributes: { "skill.name": "pr", "tool.success": true } }),
      makeSpan({ spanId: "s2", name: "session.end", eventType: "session.end", attributes: {} }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    const hasDuration = result.sentences.some((s) => s.includes("Completed in"));
    expect(hasDuration).toBe(true);
  });

  it("never outputs undefined, NaN, or [object Object]", () => {
    const spans = [
      makeSpan({
        name: "tool.use",
        attributes: {
          "skill.name": "pr",
          "user.prompt_teaser": undefined,
          "cost.tier": { nested: "object" },
        },
      }),
      makeSpan({ spanId: "s2", name: "session.end", eventType: "session.end", attributes: {} }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    const joined = result.sentences.join(" ");
    expect(joined).not.toContain("undefined");
    expect(joined).not.toContain("NaN");
    expect(joined).not.toContain("[object Object]");
  });

  it("appends live suffix when outcome is running", () => {
    const nowMs = Date.now();
    const recentEndNs = BigInt(nowMs - 5_000) * 1_000_000n;
    const spans = [
      makeSpan({
        name: "tool.use",
        attributes: { "skill.name": "implement", "tool.success": true },
        endNs: recentEndNs,
      }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, nowMs);
    const metrics = computeMetrics(spans, 5000);
    const result = buildNarrative(spans, groups, outcome, metrics);
    expect(result.isLive).toBe(true);
    const hasLiveSuffix = result.sentences.some((s) => s.includes("in progress"));
    expect(hasLiveSuffix).toBe(true);
  });
});

describe("buildNarrative — no fetch (SC-2)", () => {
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

  it("never calls global.fetch during narrative generation", () => {
    const spans = [
      makeSpan({ name: "tool.use", attributes: { "skill.name": "pr", "tool.success": true } }),
    ];
    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 5000);
    buildNarrative(spans, groups, outcome, metrics);
    expect(fetchCallCount).toBe(0);
  });
});

describe("buildNarrative — perf budget (SC-3)", () => {
  it("runs groupBySkill + classifyOutcome + computeMetrics + buildNarrative in <50ms on 2500 spans", () => {
    // Generate 2500 spans
    const spans: SpanRow[] = Array.from({ length: 2500 }, (_, i) => ({
      spanId: `perf-${i}`,
      traceId: "trace-perf",
      parentSpanId: null,
      seq: i,
      name: i % 5 === 0 ? "tool.use" : i % 7 === 0 ? "agent.start" : "tool.use",
      eventType: null,
      agentName: i % 3 === 0 ? "claude-code" : "codex",
      skillName: null,
      agentCostTier: i % 2 === 0 ? "medium" : "low",
      taskSubject: null,
      durationMs: 500,
      startNs: BigInt(i) * 1_000_000_000n,
      endNs: BigInt(i) * 1_000_000_000n + 500_000_000n,
      attributes: {
        "skill.name": i < 1000 ? "planning" : i < 2000 ? "implement" : "qa",
      },
    }));

    const start = performance.now();

    const groups = groupBySkill(spans);
    const outcome = classifyOutcome(spans, Date.now() + 300_000);
    const metrics = computeMetrics(spans, 1_250_000);
    buildNarrative(spans, groups, outcome, metrics);

    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
  });
});
