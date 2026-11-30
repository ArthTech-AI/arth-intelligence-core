/**
 * kg-layout — pure layout for the interactive knowledge graph (no React/xyflow
 * here, so it's unit-testable). Maps a normalized KnowledgeGraph + the set of
 * expanded clusters/sections → positioned nodes/edges for @xyflow/react.
 *
 * Hierarchy (C4, three levels):
 *   Level 1 (cluster):  one node per TYPE cluster (container).  Click to drill in.
 *   Level 2 (section):  parent_section groups within a cluster.  Click to drill in.
 *                       Nodes whose section is null appear as leaves directly here.
 *   Level 3 (leaf):     individual knowledge-graph nodes inside a section.
 *
 * Edges between leaf nodes render only when BOTH ends are visible, keeping the
 * high-level view clean.
 */

import type { KnowledgeGraph } from "@arth/engine";

export interface FlowNode {
  id: string;
  type: "cluster" | "section" | "leaf";
  label: string;
  cluster: string; // type key
  x: number;
  y: number;
  /** member count for cluster and section nodes (drives label). */
  count?: number;
}
export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  weight: number;
}
export interface KgFlow {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

// Hierarchical column layout (C4-style).
// Each type-cluster is a column; sections and leaves stack vertically beneath it.
const COL_W = 300; // horizontal gap between cluster columns
const ROW_H = 58; // vertical gap between rows
const CLUSTER_BOTTOM = 110; // y-offset for first child below a cluster header
const SECTION_INDENT = 0; // sections sit in same column as cluster (distinguished by style)
const LEAF_INDENT = 20; // leaves indent slightly under their section

/**
 * Build the xyflow nodes/edges for the knowledge graph.
 *
 * @param graph           Normalized KnowledgeGraph from the engine.
 * @param expandedClusters Set of cluster IDs whose children are visible.
 * @param expandedSections Set of section keys (`${clusterId}::${sectionName}`)
 *                         whose leaf nodes are visible.  Optional — defaults to
 *                         empty (all sections collapsed).
 */
export function buildKgFlow(
  graph: KnowledgeGraph,
  expandedClusters: ReadonlySet<string>,
  expandedSections: ReadonlySet<string> = new Set(),
): KgFlow {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const clusters = graph.clusters;

  // leaf id → its cluster (type), for aggregating cross-cluster relationships
  const leafCluster = new Map<string, string>();
  for (const n of graph.nodes) leafCluster.set(n.id, n.type);

  // Level 1: cluster "containers" in a top row.
  const clusterX = new Map<string, number>();
  clusters.forEach((c, ci) => {
    const x = ci * COL_W;
    clusterX.set(c.id, x);
    nodes.push({
      id: `cluster:${c.id}`,
      type: "cluster",
      label: c.label,
      cluster: c.id,
      x,
      y: 0,
      count: c.count,
    });
  });

  // Level-1 relationships: aggregate member↔member edges up to cluster↔cluster
  // so the high-level (collapsed) view shows how containers relate.
  const pair = new Map<string, number>();
  for (const e of graph.edges) {
    const ca = leafCluster.get(e.source);
    const cb = leafCluster.get(e.target);
    if (!ca || !cb || ca === cb) continue;
    const key = ca < cb ? `${ca}|${cb}` : `${cb}|${ca}`;
    pair.set(key, (pair.get(key) ?? 0) + 1);
  }
  for (const [key, w] of pair) {
    const [a, b] = key.split("|");
    edges.push({
      id: `ce:${key}`,
      source: `cluster:${a}`,
      target: `cluster:${b}`,
      weight: Math.min(1 + w / 6, 5),
    });
  }

  // Level 2 & 3: drill into a cluster → sections (and any null-section leaves)
  //              drill into a section → its leaf nodes.
  const visibleLeaf = new Set<string>();

  for (const c of clusters) {
    if (!expandedClusters.has(c.id)) continue;

    const x = clusterX.get(c.id)!;
    const members = graph.nodes.filter((n) => n.type === c.id);

    // Partition: null-section nodes appear as direct leaves; sectioned nodes
    // are grouped behind a section header.
    const directLeaves = members.filter((n) => !n.section);
    const bySection = new Map<string, typeof members>();
    for (const m of members) {
      if (!m.section) continue;
      if (!bySection.has(m.section)) bySection.set(m.section, []);
      bySection.get(m.section)!.push(m);
    }

    let rowY = CLUSTER_BOTTOM;

    // Null-section nodes: directly attached to the cluster (fallback path).
    for (const m of directLeaves) {
      nodes.push({
        id: `leaf:${m.id}`,
        type: "leaf",
        label: m.label,
        cluster: c.id,
        x: x + LEAF_INDENT,
        y: rowY,
      });
      visibleLeaf.add(m.id);
      rowY += ROW_H;
    }

    // Section nodes + their children (Level 2 → Level 3).
    for (const [sectionName, sectionMembers] of bySection) {
      const sectionKey = `${c.id}::${sectionName}`;
      const isSectionExpanded = expandedSections.has(sectionKey);

      nodes.push({
        id: `section:${sectionKey}`,
        type: "section",
        label: sectionName,
        cluster: c.id,
        x: x + SECTION_INDENT,
        y: rowY,
        count: sectionMembers.length,
      });
      rowY += ROW_H;

      if (isSectionExpanded) {
        for (const m of sectionMembers) {
          nodes.push({
            id: `leaf:${m.id}`,
            type: "leaf",
            label: m.label,
            cluster: c.id,
            x: x + LEAF_INDENT,
            y: rowY,
          });
          visibleLeaf.add(m.id);
          rowY += ROW_H;
        }
      }
    }
  }

  // Leaf-level edges render only when both endpoints are visible.
  for (const e of graph.edges) {
    if (visibleLeaf.has(e.source) && visibleLeaf.has(e.target)) {
      edges.push({
        id: `e:${e.source}-${e.target}`,
        source: `leaf:${e.source}`,
        target: `leaf:${e.target}`,
        weight: e.weight,
      });
    }
  }

  return { nodes, edges };
}
