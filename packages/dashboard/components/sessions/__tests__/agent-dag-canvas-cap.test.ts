/**
 * CAP Phase 5 — buildInclusiveCostMap unit tests.
 *
 * Self/inclusive rollup toggle: in "inclusive" mode the AgentDagCanvas
 * computes parent.costUsd = own cost + sum of direct children via
 * buildInclusiveCostMap(). These tests cover the pure logic without DOM.
 */

import { describe, it, expect } from "vitest";
import { buildInclusiveCostMap } from "../agent-dag-canvas";
import type { AgentNode as AgentNodeData } from "@/lib/queries-agent-dag";

function makeNode(id: string, costUsd: number | null, childNodeIds: string[] = []): AgentNodeData {
  return {
    id,
    kind: "agent",
    label: id,
    slug: id,
    phase: "build",
    order: 1,
    startNs: 0,
    model: null,
    modelTier: null,
    durationMs: 100,
    costUsd,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    status: "done",
    spanCount: 1,
    toolErrorCount: 0,
    toolCounts: [],
    toolBreakdown: [],
    taskSubject: null,
    userPromptText: null,
    responseText: null,
    assistantText: null,
    filesTouched: [],
    outcomeSummary: null,
    childAgents: [],
    updates: [],
    conversation: [],
    questions: [],
    traceId: "trace-1",
    ownerBucket: null,
    perModelCost: null,
    parentNodeId: childNodeIds.length === 0 ? null : "some-parent",
    childNodeIds,
    turnIdx: null,
  };
}

describe("buildInclusiveCostMap", () => {
  it("returns empty map when no nodes have children", () => {
    const nodes = [makeNode("a", 0.05), makeNode("b", 0.02)];
    const result = buildInclusiveCostMap(nodes);
    expect(result.size).toBe(0);
  });

  it("sums parent own cost + child costs", () => {
    const parent = makeNode("parent", 0.10, ["child-1", "child-2"]);
    const child1 = makeNode("child-1", 0.05);
    const child2 = makeNode("child-2", 0.03);
    const result = buildInclusiveCostMap([parent, child1, child2]);
    expect(result.get("parent")).toBeCloseTo(0.18, 6);
  });

  it("handles parent with own null cost + children with real cost", () => {
    const parent = makeNode("parent", null, ["child-1"]);
    const child = makeNode("child-1", 0.07);
    const result = buildInclusiveCostMap([parent, child]);
    // null + 0.07 = 0.07 (null treated as 0 when child adds to it)
    expect(result.get("parent")).toBeCloseTo(0.07, 6);
  });

  it("preserves null when both parent and child cost are null", () => {
    const parent = makeNode("parent", null, ["child-1"]);
    const child = makeNode("child-1", null);
    const result = buildInclusiveCostMap([parent, child]);
    // No child contributes a non-null value → parent stays null
    expect(result.get("parent")).toBeNull();
  });

  it("skips missing child ids gracefully", () => {
    const parent = makeNode("parent", 0.05, ["ghost-child"]);
    const result = buildInclusiveCostMap([parent]);
    // ghost-child not in nodes → only own cost
    expect(result.get("parent")).toBeCloseTo(0.05, 6);
  });

  it("EC-4: inclusive sum of zero-cost children remains zero", () => {
    const parent = makeNode("parent", 0, ["child-1", "child-2"]);
    const child1 = makeNode("child-1", 0);
    const child2 = makeNode("child-2", 0);
    const result = buildInclusiveCostMap([parent, child1, child2]);
    expect(result.get("parent")).toBeCloseTo(0, 6);
  });

  it("does not add a map entry for leaf nodes", () => {
    const parent = makeNode("parent", 0.05, ["child-1"]);
    const child = makeNode("child-1", 0.02);
    const result = buildInclusiveCostMap([parent, child]);
    // Only parent gets an entry; leaf nodes are unchanged
    expect(result.has("parent")).toBe(true);
    expect(result.has("child-1")).toBe(false);
  });

  it("handles multiple parent nodes independently", () => {
    const parentA = makeNode("parentA", 0.10, ["childA"]);
    const childA = makeNode("childA", 0.05);
    const parentB = makeNode("parentB", 0.20, ["childB"]);
    const childB = makeNode("childB", 0.08);
    const result = buildInclusiveCostMap([parentA, childA, parentB, childB]);
    expect(result.get("parentA")).toBeCloseTo(0.15, 6);
    expect(result.get("parentB")).toBeCloseTo(0.28, 6);
  });
});
