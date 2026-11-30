import { describe, it, expect } from "vitest";
import { interpretUnit } from "../interpret-unit";
import type { AgentNode } from "../queries-agent-dag";

// Minimal AgentNode factory — only the fields interpretUnit reads.
function node(partial: Partial<AgentNode>): AgentNode {
  return {
    id: "n1", traceId: "t1", kind: "toolkit-skill", slug: "planning", label: "Planning",
    order: 1, startNs: 0, status: "done", durationMs: 0, costUsd: null, spanCount: 0, model: null,
    toolCounts: [], toolBreakdown: [], toolErrorCount: 0,
    userPromptText: null, taskSubject: null, responseText: null, assistantText: null,
    outcomeSummary: null, filesTouched: [], childAgents: [], childNodeIds: [], parentNodeId: null,
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    ownerBucket: null, perModelCost: null, turnIdx: null,
    ...partial,
  } as AgentNode;
}

describe("interpretUnit — deterministic, grounded in real counts", () => {
  it("groups tools into plain-language moves, ordered by call volume", () => {
    const r = interpretUnit(node({
      toolCounts: [
        { tool: "Read", n: 23 }, { tool: "Glob", n: 15 }, { tool: "Bash", n: 15 },
        { tool: "WebSearch", n: 10 }, { tool: "SendMessage", n: 24 }, { tool: "Edit", n: 9 },
      ],
    }));
    const labels = r.navigation.map((m) => m.label);
    expect(labels).toContain("Explored the codebase");   // Read+Glob = 38
    expect(labels).toContain("Coordinated a sub-agent team"); // SendMessage = 24
    expect(labels).toContain("Searched the web");
    expect(labels).toContain("Ran shell commands");
    expect(labels).toContain("Edited files");
    // ordered by count desc — codebase exploration (38) leads
    expect(r.navigation[0].label).toBe("Explored the codebase");
    expect(r.navigation[0].count).toBe(38);
  });

  it("never fabricates: unknown tools surface literally", () => {
    const r = interpretUnit(node({ toolCounts: [{ tool: "FrobnicateWidget", n: 3 }] }));
    expect(r.navigation).toEqual([
      { label: "Used FrobnicateWidget", count: 3, tools: ["FrobnicateWidget"] },
    ]);
  });

  it("recognises KB / knowledge-base tools", () => {
    const r = interpretUnit(node({ toolCounts: [{ tool: "kb-graph", n: 2 }, { tool: "mcp__memory__search", n: 1 }] }));
    expect(r.navigation.find((m) => m.label === "Consulted the knowledge base")?.count).toBe(3);
  });

  it("headline reflects skill kind + sub-agent count", () => {
    expect(interpretUnit(node({ kind: "toolkit-skill", slug: "planning",
      childAgents: [{ subagentType: "architect", prompt: null, description: null, durationMs: 0, outcome: null, startNs: 0 }] })).headline)
      .toBe("Ran the /planning toolkit skill with 1 sub-agent.");
    // Third-party plugin skill is labelled distinctly (not a generic skill/agent).
    expect(interpretUnit(node({ kind: "third-party", slug: "somefoo" })).headline)
      .toBe("Ran the /somefoo third-party plugin skill.");
    // Pure-lifecycle naked unit → bootstrap label; naked unit with tool activity → conversation.
    expect(interpretUnit(node({ kind: "naked" })).headline).toBe("Session start — bootstrap only (no skill, prompt, or tools).");
    expect(interpretUnit(node({ kind: "naked", toolCounts: [{ tool: "Bash", n: 2 }] })).headline).toBe("Direct conversation — no skill invoked.");
  });

  it("passes through the real ask + outcome verbatim (no invention)", () => {
    const r = interpretUnit(node({ userPromptText: "/planning video avatar", responseText: "Plan complete." }));
    expect(r.ask).toBe("/planning video avatar");
    expect(r.outcome).toBe("Plan complete.");
  });

  it("empty unit → empty navigation, no fabricated activity", () => {
    const r = interpretUnit(node({}));
    expect(r.navigation).toEqual([]);
    expect(r.ask).toBeNull();
    expect(r.outcome).toBeNull();
  });
});
