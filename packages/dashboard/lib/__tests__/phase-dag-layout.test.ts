import { describe, it, expect } from "vitest";
import { buildPhaseFlow, currentPhaseKey, type ControlRoomPhase } from "../phase-dag-layout";

const phases: ControlRoomPhase[] = [
  { key: "discover", label: "Discover", status: "done", steps: [{ label: "Clone" }, { label: "Scan" }] },
  { key: "analyze", label: "Analyze", status: "running", steps: [{ label: "Profile" }] },
  { key: "recommend", label: "Recommend", status: "pending", steps: [{ label: "Tech debt" }] },
];

describe("buildPhaseFlow", () => {
  it("one node per phase, laid left-to-right", () => {
    const { nodes } = buildPhaseFlow(phases);
    expect(nodes).toHaveLength(3);
    expect(nodes[0]!.x).toBeLessThan(nodes[1]!.x);
    expect(nodes[1]!.x).toBeLessThan(nodes[2]!.x);
    expect(nodes.every((n) => n.y === nodes[0]!.y)).toBe(true);
  });
  it("edges connect consecutive phases, marked done when source is done", () => {
    const { edges } = buildPhaseFlow(phases);
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({ source: "discover", target: "analyze", done: true });
    expect(edges[1]).toMatchObject({ source: "analyze", target: "recommend", done: false });
  });
  it("carries status + step count for canvas styling", () => {
    const { nodes } = buildPhaseFlow(phases);
    expect(nodes[0]).toMatchObject({ status: "done", stepCount: 2 });
    expect(nodes[1]).toMatchObject({ status: "running", stepCount: 1 });
  });
  it("empty phases → empty flow (no crash)", () => {
    expect(buildPhaseFlow([])).toEqual({ nodes: [], edges: [] });
  });
});

describe("currentPhaseKey", () => {
  it("prefers the running phase", () => {
    expect(currentPhaseKey(phases)).toBe("analyze");
  });
  it("falls back to first pending when nothing running", () => {
    const p = phases.map((x) => ({ ...x, status: x.status === "running" ? ("done" as const) : x.status }));
    expect(currentPhaseKey(p)).toBe("recommend");
  });
  it("null when all done", () => {
    expect(currentPhaseKey(phases.map((x) => ({ ...x, status: "done" as const })))).toBeNull();
  });
});

// ─── B1+B2 enrichment fields ───────────────────────────────────────────────────

describe("buildPhaseFlow — B1+B2 enrichment fields", () => {
  it("passes costUsd through to nodes when provided", () => {
    const enriched: ControlRoomPhase[] = [
      { key: "p1", label: "Phase 1", status: "done", steps: [], costUsd: 0.0042 },
      { key: "p2", label: "Phase 2", status: "running", steps: [], costUsd: undefined },
    ];
    const { nodes } = buildPhaseFlow(enriched);
    expect(nodes[0]!.costUsd).toBe(0.0042);
    expect(nodes[1]!.costUsd).toBeUndefined();
  });

  it("passes elapsedMs through to nodes when provided", () => {
    const enriched: ControlRoomPhase[] = [
      { key: "p1", label: "Phase 1", status: "done", steps: [], elapsedMs: 45000 },
    ];
    const { nodes } = buildPhaseFlow(enriched);
    expect(nodes[0]!.elapsedMs).toBe(45000);
  });

  it("passes model through to nodes when provided", () => {
    const enriched: ControlRoomPhase[] = [
      { key: "p1", label: "Phase 1", status: "running", steps: [], model: "claude-sonnet-4-5" },
    ];
    const { nodes } = buildPhaseFlow(enriched);
    expect(nodes[0]!.model).toBe("claude-sonnet-4-5");
  });

  it("passes startedAt through to nodes when provided", () => {
    const ts = "2026-07-04T10:00:00.000Z";
    const enriched: ControlRoomPhase[] = [
      { key: "p1", label: "Phase 1", status: "running", steps: [], startedAt: ts },
    ];
    const { nodes } = buildPhaseFlow(enriched);
    expect(nodes[0]!.startedAt).toBe(ts);
  });

  it("all enrichment fields are undefined when not provided (backward compat)", () => {
    const { nodes } = buildPhaseFlow(phases);
    for (const n of nodes) {
      expect(n.costUsd).toBeUndefined();
      expect(n.elapsedMs).toBeUndefined();
      expect(n.model).toBeUndefined();
      expect(n.startedAt).toBeUndefined();
    }
  });
});
