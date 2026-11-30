import { describe, it, expect } from "vitest";
import { buildKgFlow } from "../kg-layout";
import type { KnowledgeGraph } from "@arth/engine";

/** Mixed graph: some nodes have a section, one does not. */
const GRAPH: KnowledgeGraph = {
  nodes: [
    { id: "c1", label: "Conv 1", type: "convention", section: "Security", keywords: ["a", "b"], weight: 1, source: null },
    { id: "c2", label: "Conv 2", type: "convention", section: "Security", keywords: ["a", "b"], weight: 1, source: null },
    { id: "d1", label: "Dom 1", type: "domain", section: null, keywords: ["x"], weight: 1, source: null },
  ],
  edges: [{ source: "c1", target: "c2", weight: 2 }],
  clusters: [
    { id: "convention", label: "Conventions", count: 2 },
    { id: "domain", label: "Domain", count: 1 },
  ],
};

/** Graph with nodes that have no sections at all (pure 2-level fallback). */
const GRAPH_NO_SECTIONS: KnowledgeGraph = {
  nodes: [
    { id: "n1", label: "Node 1", type: "pattern", section: null, keywords: ["p"], weight: 1, source: null },
    { id: "n2", label: "Node 2", type: "pattern", section: null, keywords: ["p"], weight: 1, source: null },
  ],
  edges: [{ source: "n1", target: "n2", weight: 1 }],
  clusters: [{ id: "pattern", label: "Patterns", count: 2 }],
};

describe("buildKgFlow — Level 1 (clusters only)", () => {
  it("collapsed: one node per cluster, no leaves or sections, no leaf edges", () => {
    const f = buildKgFlow(GRAPH, new Set());
    expect(f.nodes.map((n) => n.id).sort()).toEqual(["cluster:convention", "cluster:domain"]);
    expect(f.nodes.every((n) => n.type === "cluster")).toBe(true);
    expect(f.nodes.find((n) => n.id === "cluster:convention")?.count).toBe(2);
    // No leaf edges when collapsed (cross-cluster container edges may still appear)
    expect(f.edges.filter((e) => e.id.startsWith("e:"))).toEqual([]);
  });
});

describe("buildKgFlow — Level 2 (cluster expanded → sections visible)", () => {
  it("expanding a cluster shows its section nodes, not leaves", () => {
    const f = buildKgFlow(GRAPH, new Set(["convention"]));
    const sections = f.nodes.filter((n) => n.type === "section");
    const leaves = f.nodes.filter((n) => n.type === "leaf");
    expect(sections.map((n) => n.id)).toEqual(["section:convention::Security"]);
    expect(sections[0]?.count).toBe(2);
    // Leaves are NOT visible yet (section not expanded)
    expect(leaves).toEqual([]);
    // No leaf edges either
    expect(f.edges.filter((e) => e.id.startsWith("e:"))).toEqual([]);
  });

  it("null-section nodes appear as direct leaves when cluster is expanded", () => {
    const f = buildKgFlow(GRAPH, new Set(["domain"]));
    const leaves = f.nodes.filter((n) => n.type === "leaf");
    expect(leaves.map((n) => n.id)).toEqual(["leaf:d1"]);
    // No sections for domain cluster (all nodes have section=null)
    expect(f.nodes.filter((n) => n.type === "section")).toEqual([]);
  });

  it("cluster with only null-section nodes renders leaves directly (2-level fallback)", () => {
    const f = buildKgFlow(GRAPH_NO_SECTIONS, new Set(["pattern"]));
    const leaves = f.nodes.filter((n) => n.type === "leaf");
    expect(leaves.map((n) => n.id).sort()).toEqual(["leaf:n1", "leaf:n2"]);
    // Edges visible because both ends are direct leaves
    expect(f.edges.filter((e) => e.id.startsWith("e:"))).toHaveLength(1);
  });
});

describe("buildKgFlow — Level 3 (section expanded → leaves visible)", () => {
  it("expanding a section reveals its leaf nodes", () => {
    const f = buildKgFlow(GRAPH, new Set(["convention"]), new Set(["convention::Security"]));
    const leaves = f.nodes.filter((n) => n.type === "leaf").map((n) => n.id).sort();
    expect(leaves).toEqual(["leaf:c1", "leaf:c2"]);
    // Edge visible when both leaf ends are expanded
    expect(f.edges.filter((e) => e.id.startsWith("e:"))).toHaveLength(1);
    expect(f.edges[0]).toMatchObject({ source: "leaf:c1", target: "leaf:c2", weight: 2 });
  });

  it("leaf edges hidden when only one end's section is expanded", () => {
    // domain has no sections, convention not expanded — c1/c2 invisible → no leaf edge
    const f = buildKgFlow(GRAPH, new Set(["domain"]), new Set(["convention::Security"]));
    expect(f.edges.filter((e) => e.id.startsWith("e:"))).toEqual([]);
    // domain's null-section leaf is visible
    expect(f.nodes.find((n) => n.id === "leaf:d1")).toBeDefined();
  });

  it("section remains collapsed when cluster is not expanded", () => {
    // expandedSections includes the key but cluster is NOT expanded — section node never renders
    const f = buildKgFlow(GRAPH, new Set(), new Set(["convention::Security"]));
    expect(f.nodes.filter((n) => n.type !== "cluster")).toEqual([]);
  });
});

describe("buildKgFlow — layout", () => {
  it("positions are finite numbers (deterministic layout)", () => {
    const f = buildKgFlow(GRAPH, new Set(["convention", "domain"]), new Set(["convention::Security"]));
    for (const n of f.nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
    }
  });

  it("sections and leaves are positioned below their cluster header (y > 0)", () => {
    const f = buildKgFlow(GRAPH, new Set(["convention"]), new Set(["convention::Security"]));
    const nonClusters = f.nodes.filter((n) => n.type !== "cluster");
    for (const n of nonClusters) {
      expect(n.y).toBeGreaterThan(0);
    }
  });
});
