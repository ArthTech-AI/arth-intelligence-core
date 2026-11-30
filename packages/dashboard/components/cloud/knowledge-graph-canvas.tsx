"use client";

/**
 * KnowledgeGraphCanvas — interactive hierarchical knowledge graph.
 * Reuses @xyflow/react (same lib as the session DAG) for drag/pan/zoom/fit/minimap.
 * Layout is the pure, tested buildKgFlow(); this component renders + handles the
 * three-level drill-down interaction:
 *
 *   Level 1 — cluster containers (one per knowledge type).  Click to expand.
 *   Level 2 — section groups (from parent_section).  Click to expand.
 *             Nodes with no section appear as leaves directly here.
 *   Level 3 — individual knowledge nodes inside a section.
 */

import { useCallback, useMemo, useState } from "react";
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  Panel,
  ReactFlowProvider,
  type Node,
  type Edge,
  type NodeMouseHandler,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { KnowledgeGraph } from "@arth/engine";
import { buildKgFlow } from "@/lib/kg-layout";

const TYPE_COLOR: Record<string, string> = {
  convention: "#6366f1",
  pattern: "#10b981",
  domain: "#f59e0b",
  decision: "#ec4899",
  vocabulary: "#06b6d4",
  otel: "#a855f7",
};
const color = (t: string) => TYPE_COLOR[t] ?? "#64748b";

function Inner({ graph }: { graph: KnowledgeGraph }) {
  // C4 drill-down state: which clusters and which sections are expanded.
  const [expandedClusters, setExpandedClusters] = useState<ReadonlySet<string>>(new Set());
  const [expandedSections, setExpandedSections] = useState<ReadonlySet<string>>(new Set());

  const flow = useMemo(
    () => buildKgFlow(graph, expandedClusters, expandedSections),
    [graph, expandedClusters, expandedSections],
  );

  const nodes: Node[] = useMemo(
    () =>
      flow.nodes.map((n) => {
        const c = color(n.cluster);
        const isCluster = n.type === "cluster";
        const isSection = n.type === "section";

        // Chevrons make the drill-down affordance obvious.
        let label: string;
        if (isCluster) {
          const chevron = expandedClusters.has(n.cluster) ? "▾" : "▸";
          label = `${chevron}  ${n.label} · ${n.count}`;
        } else if (isSection) {
          const sectionKey = `${n.cluster}::${n.label}`;
          const chevron = expandedSections.has(sectionKey) ? "▾" : "▸";
          label = `${chevron}  ${n.label} · ${n.count}`;
        } else {
          label = n.label;
        }

        return {
          id: n.id,
          position: { x: n.x, y: n.y },
          data: { label },
          draggable: true,
          style: {
            background: isCluster ? c : isSection ? `${c}28` : "#0f1117",
            color: isCluster ? "#fff" : isSection ? "#e2e8f0" : "#cbd5e1",
            border: `1.5px solid ${c}`,
            borderRadius: isCluster ? 999 : isSection ? 10 : 8,
            padding: isCluster ? "10px 16px" : isSection ? "7px 12px" : "6px 10px",
            fontSize: isCluster ? 13 : isSection ? 12 : 11,
            fontWeight: isCluster ? 700 : isSection ? 600 : 500,
            width: isCluster ? undefined : 200,
            cursor: isCluster || isSection ? "pointer" : "default",
            boxShadow: isCluster ? `0 0 18px ${c}55` : isSection ? `0 0 8px ${c}33` : "none",
          },
        } satisfies Node;
      }),
    [flow, expandedClusters, expandedSections],
  );

  const edges: Edge[] = useMemo(
    () =>
      flow.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        animated: false,
        style: { stroke: "#7c8aa5", strokeWidth: Math.min(1.2 + e.weight * 0.6, 4), opacity: 0.9 },
      })),
    [flow],
  );

  const onNodeClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      if (node.id.startsWith("cluster:")) {
        const clusterId = node.id.slice("cluster:".length);
        const isExpanding = !expandedClusters.has(clusterId);
        setExpandedClusters((prev) => {
          const s = new Set(prev);
          if (s.has(clusterId)) s.delete(clusterId);
          else s.add(clusterId);
          return s;
        });
        // Collapsing a cluster: clean up its expanded sections so re-expansion
        // starts fresh (collapsed sections).
        if (!isExpanding) {
          setExpandedSections((prev) => {
            const prefix = `${clusterId}::`;
            const s = new Set([...prev].filter((k) => !k.startsWith(prefix)));
            return s;
          });
        }
      } else if (node.id.startsWith("section:")) {
        const sectionKey = node.id.slice("section:".length);
        setExpandedSections((prev) => {
          const s = new Set(prev);
          if (s.has(sectionKey)) s.delete(sectionKey);
          else s.add(sectionKey);
          return s;
        });
      }
    },
    [expandedClusters],
  );

  // "Expand all" opens every cluster and every section simultaneously.
  const allClusterIds = useMemo(() => graph.clusters.map((c) => c.id), [graph]);
  const allSectionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const n of graph.nodes) {
      if (n.section) keys.add(`${n.type}::${n.section}`);
    }
    return [...keys];
  }, [graph]);

  const allOpen =
    allClusterIds.length > 0 &&
    expandedClusters.size >= allClusterIds.length &&
    expandedSections.size >= allSectionKeys.length;

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodeClick={onNodeClick}
      fitView
      fitViewOptions={{ padding: 0.25 }}
      minZoom={0.2}
      maxZoom={2}
      colorMode="dark"
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#1e293b" />
      <Controls showInteractive={false} />
      <Panel position="top-left">
        <div className="flex items-center gap-2 rounded-md border border-neutral-700 bg-neutral-900/90 px-3 py-1.5 text-[11px] text-neutral-300 backdrop-blur">
          <span className="text-neutral-400">▸ Click container → section → nodes to drill in</span>
          <button
            type="button"
            onClick={() => {
              if (allOpen) {
                setExpandedClusters(new Set());
                setExpandedSections(new Set());
              } else {
                setExpandedClusters(new Set(allClusterIds));
                setExpandedSections(new Set(allSectionKeys));
              }
            }}
            className="rounded border border-neutral-600 px-2 py-0.5 text-neutral-200 hover:border-neutral-400 hover:bg-neutral-800 transition-colors"
          >
            {allOpen ? "Collapse all" : "Expand all"}
          </button>
        </div>
      </Panel>
    </ReactFlow>
  );
}

export function KnowledgeGraphCanvas({ graph }: { graph: KnowledgeGraph }) {
  if (graph.nodes.length === 0) return null;
  return (
    <div className="h-[520px] w-full rounded-lg border border-neutral-800 bg-neutral-950/60 overflow-hidden">
      <ReactFlowProvider>
        <Inner graph={graph} />
      </ReactFlowProvider>
    </div>
  );
}
