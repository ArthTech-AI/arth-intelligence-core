import { describe, it, expect } from "vitest";
import { groupBySkill } from "../group-by-skill";
import type { SpanRow } from "@/lib/traces-schema";

// Minimal SpanRow factory
function makeSpan(
  spanId: string,
  name: string,
  skillName: string | null,
  startNs: bigint,
  endNs: bigint,
  overrides: Partial<SpanRow> = {},
): SpanRow {
  return {
    spanId,
    traceId: "trace-test",
    parentSpanId: null,
    seq: 1,
    name,
    eventType: null,
    agentName: null,
    skillName: null,
    agentCostTier: null,
    taskSubject: null,
    durationMs: Number(endNs - startNs) / 1_000_000,
    startNs,
    endNs,
    attributes: skillName ? { "skill.name": skillName } : null,
    ...overrides,
  };
}

describe("groupBySkill", () => {
  it("returns an empty array for empty spans", () => {
    expect(groupBySkill([])).toEqual([]);
  });

  it("groups all spans into null bucket when none have skill.name", () => {
    const spans = [
      makeSpan("s1", "tool.use", null, 0n, 1_000_000n),
      makeSpan("s2", "agent.start", null, 1_000_000n, 2_000_000n),
    ];
    const groups = groupBySkill(spans);
    expect(groups).toHaveLength(1);
    expect(groups[0].skillName).toBeNull();
    expect(groups[0].spans).toHaveLength(2);
  });

  it("creates separate groups for different skill names", () => {
    const spans = [
      makeSpan("s1", "agent.start", "planning", 0n, 100_000_000n),
      makeSpan("s2", "tool.use", "planning", 50_000_000n, 80_000_000n),
      makeSpan("s3", "agent.start", "implement", 200_000_000n, 600_000_000n),
    ];
    const groups = groupBySkill(spans);
    expect(groups).toHaveLength(2);
    const names = groups.map((g) => g.skillName);
    expect(names).toContain("planning");
    expect(names).toContain("implement");
  });

  it("sorts groups chronologically by startNs", () => {
    const spans = [
      makeSpan("s3", "agent.start", "qa", 3_000_000_000n, 4_000_000_000n),
      makeSpan("s1", "agent.start", "planning", 1_000_000_000n, 2_000_000_000n),
      makeSpan("s2", "agent.start", "implement", 2_000_000_000n, 3_000_000_000n),
    ];
    const groups = groupBySkill(spans);
    expect(groups[0].skillName).toBe("planning");
    expect(groups[1].skillName).toBe("implement");
    expect(groups[2].skillName).toBe("qa");
  });

  it("counts tool calls and failures per group", () => {
    const spans = [
      makeSpan("s1", "tool.use", "pr", 0n, 1_000_000n, {
        attributes: { "skill.name": "pr", "tool.success": true },
      }),
      makeSpan("s2", "tool.fail", "pr", 1_000_000n, 2_000_000n, {
        attributes: { "skill.name": "pr", "tool.success": false, error: "oops" },
      }),
    ];
    const groups = groupBySkill(spans);
    expect(groups).toHaveLength(1);
    expect(groups[0].toolCallCount).toBe(2);
    expect(groups[0].failureCount).toBe(1);
  });

  it("collects distinct agentNames", () => {
    const spans = [
      makeSpan("s1", "agent.start", "implement", 0n, 100_000_000n, {
        agentName: "claude-code",
        attributes: { "skill.name": "implement" },
      }),
      makeSpan("s2", "agent.start", "implement", 50_000_000n, 90_000_000n, {
        agentName: "claude-code",
        attributes: { "skill.name": "implement" },
      }),
      makeSpan("s3", "agent.start", "implement", 60_000_000n, 95_000_000n, {
        agentName: "codex",
        attributes: { "skill.name": "implement" },
      }),
    ];
    const groups = groupBySkill(spans);
    expect(groups[0].agentNames.size).toBe(2);
    expect([...groups[0].agentNames]).toContain("claude-code");
    expect([...groups[0].agentNames]).toContain("codex");
  });

  it("computes group durationMs from min startNs to max endNs", () => {
    const spans = [
      makeSpan("s1", "tool.use", "pr", 0n, 1_000_000_000n),         // 1s
      makeSpan("s2", "tool.use", "pr", 500_000_000n, 2_000_000_000n), // ends at 2s
    ];
    const groups = groupBySkill(spans);
    // 0ns to 2_000_000_000ns = 2000ms
    expect(groups[0].durationMs).toBe(2000);
  });

  it("handles permission.denied spans as failures", () => {
    const spans = [
      makeSpan("s1", "permission.denied", "implement", 0n, 1_000_000n, {
        attributes: { "skill.name": "implement" },
      }),
    ];
    const groups = groupBySkill(spans);
    expect(groups[0].failureCount).toBe(1);
  });

  it("mixes null skill and named skill into separate buckets", () => {
    const spans = [
      makeSpan("s1", "tool.use", null, 0n, 1_000_000n),
      makeSpan("s2", "tool.use", "pr", 2_000_000n, 3_000_000n),
    ];
    const groups = groupBySkill(spans);
    expect(groups).toHaveLength(2);
    const nullGroup = groups.find((g) => g.skillName === null);
    const prGroup = groups.find((g) => g.skillName === "pr");
    expect(nullGroup).toBeDefined();
    expect(prGroup).toBeDefined();
  });
});
