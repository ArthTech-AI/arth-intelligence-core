"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  MarkerType,
  type Edge,
  type NodeMouseHandler,
  useReactFlow,
  useNodesState,
  useEdgesState,
  ReactFlowProvider,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { SessionAgentDag, AgentNode as AgentNodeData } from "@/lib/queries-agent-dag";
import { useSessionStream } from "@/lib/use-session-stream";
import {
  OWNER_BUCKET_STYLE,
  OWNER_BUCKET_LABEL,
  type OwnerFilterContext,
} from "@/lib/use-owner-filter";
import type { OwnerBucket } from "@/lib/queries-cost-rollup";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { PhaseHeader } from "./phase-header";
import { AgentNode, type AgentFlowNode } from "./agent-node";
import { AgentParentNode, type AgentParentFlowNode } from "./agent-parent-node";
import { AgentDetailPane } from "./agent-detail-pane";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

/** A marker annotation dropped mid-session via POST /api/markers/:sessionId */
export interface MarkerAnnotation {
  label: string;
  /** ISO timestamp of the marker span */
  timestamp: string;
}

export interface AgentDagCanvasProps {
  dag: SessionAgentDag;
  live: boolean;
  /** Node id to auto-select on mount (cross-link from Story view) */
  initialSelectedNodeId?: string | null;
  /** Called once after the initial node has been applied */
  onInitialNodeConsumed?: () => void;
  /** T16: arth.marker.label spans to render as glyph overlays in the canvas */
  markers?: MarkerAnnotation[];
  /** US-9: shared owner-filter state from SessionViewToggle — dims non-matching nodes */
  ownerFilter?: OwnerFilterContext;
}

// ─── Layout constants ─────────────────────────────────────────────────────────

const NODE_HEIGHT = 160;
const PHASE_GAP_X = 400;
const NODE_GAP_Y = 80;
const CHILD_HEIGHT = 100;
const CHILD_GAP_Y = 16;
const PARENT_HEADER_HEIGHT = 80; // header + metadata rows
const PARENT_PADDING = 16;
const NODE_WIDTH = 192; // w-48 = 12rem = 192px
const CHILD_WIDTH = 176; // w-44 = 11rem = 176px

const PHASE_ORDER = ["discover", "plan", "build", "test", "review", "other"] as const;

// ─── Layout engine ────────────────────────────────────────────────────────────

function parentHeight(childCount: number): number {
  return PARENT_HEADER_HEIGHT + childCount * (CHILD_HEIGHT + CHILD_GAP_Y) + PARENT_PADDING * 2;
}

function parentWidth(): number {
  return CHILD_WIDTH + PARENT_PADDING * 2;
}

function computeLayout(nodes: AgentNodeData[]): Map<string, { x: number; y: number; width?: number; height?: number }> {
  // Only lay out top-level nodes in the phase grid
  const topLevel = nodes.filter((n) => n.parentNodeId === null);

  const byPhase = new Map<string, AgentNodeData[]>();
  for (const phase of PHASE_ORDER) byPhase.set(phase, []);
  for (const node of topLevel) {
    (byPhase.get(node.phase) ?? byPhase.get("other")!).push(node);
  }

  const positions = new Map<string, { x: number; y: number; width?: number; height?: number }>();
  let colIdx = 0;

  for (const phase of PHASE_ORDER) {
    const phaseNodes = byPhase.get(phase)!;
    if (phaseNodes.length === 0) continue;
    const x = colIdx * PHASE_GAP_X;

    // Compute column heights accounting for parent nodes
    const nodeHeights = phaseNodes.map((n) =>
      n.childNodeIds.length > 0 ? parentHeight(n.childNodeIds.length) : NODE_HEIGHT,
    );
    const totalHeight =
      nodeHeights.reduce((s, h) => s + h, 0) + (phaseNodes.length - 1) * NODE_GAP_Y;
    const startY = -totalHeight / 2;

    let yOffset = startY;
    for (let i = 0; i < phaseNodes.length; i++) {
      const node = phaseNodes[i];
      const h = nodeHeights[i];
      if (node.childNodeIds.length > 0) {
        positions.set(node.id, {
          x,
          y: yOffset,
          width: parentWidth(),
          height: h,
        });
      } else {
        positions.set(node.id, { x, y: yOffset });
      }
      yOffset += h + NODE_GAP_Y;
    }
    colIdx++;
  }

  // Child positions are relative to their parent (React Flow extent:'parent' requirement)
  for (const node of nodes) {
    if (node.parentNodeId === null) continue;
    // turnIdx is 1-indexed
    const turnIdx = (node.turnIdx ?? 1) - 1;
    positions.set(node.id, {
      x: PARENT_PADDING,
      y: PARENT_HEADER_HEIGHT + turnIdx * (CHILD_HEIGHT + CHILD_GAP_Y) + PARENT_PADDING,
      width: CHILD_WIDTH,
      height: CHILD_HEIGHT,
    });
  }

  return positions;
}

// ─── Rollup mode ─────────────────────────────────────────────────────────────

/**
 * self: each node shows its own cost only (default).
 * inclusive: parent nodes show cost = own cost + sum of all direct children.
 *
 * This is a purely client-side aggregation over the already-fetched dag.nodes.
 * The backend inclusive CTE (EC-2, recursive parent_primitive_id walk) is for
 * the cross-tab drill; here we fold child costs into the parent node for a
 * quick visual affordance without a round-trip.
 */
type RollupMode = "self" | "inclusive";

/**
 * Build an inclusive cost map for nodes that have children.
 * Returns a Map<nodeId, inclusiveCostUsd> for parent nodes only.
 * Leaf nodes and child nodes use their own costUsd unchanged.
 */
export function buildInclusiveCostMap(nodes: AgentNodeData[]): Map<string, number | null> {
  const nodeById = new Map<string, AgentNodeData>(nodes.map((n) => [n.id, n]));
  const result = new Map<string, number | null>();

  for (const node of nodes) {
    if (node.childNodeIds.length === 0) continue; // leaf — skip
    let total: number | null = node.costUsd;
    for (const childId of node.childNodeIds) {
      const child = nodeById.get(childId);
      if (!child) continue;
      const childCost = child.costUsd;
      if (childCost !== null) {
        total = (total ?? 0) + childCost;
      }
    }
    result.set(node.id, total);
  }
  return result;
}

// ─── Node type registry ───────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nodeTypes = { agentNode: AgentNode as any, agentParentNode: AgentParentNode as any };

// ─── Session summary (shown in right pane when no node selected) ──────────────

function SessionSummary({ dag }: { dag: SessionAgentDag }) {
  const phaseCount = (["discover", "plan", "build", "test", "review", "other"] as const).filter(
    (p) => (dag.phases[p]?.agentCount ?? 0) > 0,
  ).length;

  const topNode = dag.nodes.reduce<AgentNodeData | null>((best, n) => {
    if (!best) return n;
    return (n.costUsd ?? 0) > (best.costUsd ?? 0) ? n : best;
  }, null);

  const topPct =
    topNode && dag.totalCostUsd && dag.totalCostUsd > 0
      ? Math.round(((topNode.costUsd ?? 0) / dag.totalCostUsd) * 100)
      : null;

  const s = dag.nodes.length === 1 ? "" : "s";
  const totalCost = dag.totalCostUsd !== null ? _formatCost(dag.totalCostUsd) : "—";
  const ms = dag.totalDurationMs;
  const totalDuration =
    ms < 1000 ? `${ms}ms`
    : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;

  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-5 space-y-3 flex flex-col h-full">
      <h3 className="text-[10px] font-semibold text-zinc-400 uppercase tracking-[0.18em]">
        Session summary
      </h3>
      <p className="text-[13px] text-zinc-300 leading-relaxed flex-1">
        {dag.nodes.length} work unit{s} across {phaseCount} phase{phaseCount === 1 ? "" : "s"}.
        {" "}Spent <LegacyCost>{totalCost}</LegacyCost> over {totalDuration}.
        {topNode && topPct !== null && (
          <>
            {" "}Most active:{" "}
            <span className="text-zinc-100 font-medium">{topNode.label}</span>{" "}
            ({topPct}% of cost).
          </>
        )}
      </p>
      <p className="text-[12px] text-zinc-400 italic">Click any node for details.</p>
    </div>
  );
}

// ─── Owner filter chip bar (US-9) ────────────────────────────────────────────

/** Derive the unique owner buckets present in the DAG nodes. */
function dagOwnerBuckets(nodes: AgentNodeData[]): OwnerBucket[] {
  const seen = new Set<OwnerBucket>();
  for (const n of nodes) {
    if (n.ownerBucket) seen.add(n.ownerBucket as OwnerBucket);
  }
  // Deterministic display order
  const ORDER: OwnerBucket[] = ["TK", "CC", "3P", "UC", "DC", "?"];
  return ORDER.filter((b) => seen.has(b));
}

interface OwnerFilterChipBarProps {
  buckets: OwnerBucket[];
  ownerFilter: OwnerFilterContext;
}

function OwnerFilterChipBar({ buckets, ownerFilter }: OwnerFilterChipBarProps) {
  if (buckets.length === 0) return null;

  const { selected, toggle, clearAll } = ownerFilter;
  const hasActive = selected !== null;

  return (
    <div
      className="flex items-center gap-1.5 flex-wrap"
      role="group"
      aria-label="Filter by owner"
    >
      {/* "All" clear chip — visible only when a filter is active */}
      {hasActive && (
        <button
          onClick={clearAll}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border text-[10px] font-medium border-zinc-600 bg-zinc-800 text-zinc-300 hover:bg-zinc-700 transition-colors"
          aria-label="Clear owner filter — show all"
        >
          All
        </button>
      )}
      {buckets.map((bucket) => {
        const style = OWNER_BUCKET_STYLE[bucket];
        const label = OWNER_BUCKET_LABEL[bucket];
        const isSelected = selected === null || selected.has(bucket);
        return (
          <button
            key={bucket}
            onClick={() => toggle(bucket)}
            aria-pressed={isSelected}
            aria-label={`Filter by ${label}`}
            className={`
              inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] font-medium
              transition-all duration-150
              ${isSelected
                ? style.badge
                : "text-zinc-600 bg-zinc-900 border-zinc-800 opacity-50"
              }
            `}
          >
            {/* Shape icon — a11y color+shape+text redundancy (SC-9) */}
            <span aria-hidden="true" className="text-[9px] leading-none">{style.icon}</span>
            {label}
          </button>
        );
      })}
    </div>
  );
}

// ─── MiniMap node color (mirrors owner bucket palette) ───────────────────────

function miniMapNodeColor(node: { data?: { ownerBucket?: string | null } }): string {
  const bucket = node.data?.ownerBucket as OwnerBucket | null | undefined;
  // These are hex colors matching the OWNER_BUCKET_STYLE Tailwind palette (deuteranopia-safe)
  const MAP: Record<OwnerBucket, string> = {
    TK:  "#3b82f6", // blue-500
    CC:  "#8b5cf6", // violet-500
    "3P":"#f59e0b", // amber-500
    UC:  "#06b6d4", // cyan-500
    DC:  "#22c55e", // green-500
    "?": "#52525b", // zinc-600
  };
  if (bucket && bucket in MAP) return MAP[bucket as OwnerBucket];
  return "#3f3f46"; // zinc-700 — no facts / fallback
}

// ─── Inner canvas — needs ReactFlow context for fitView ──────────────────────

function InnerCanvas({
  live,
  flowNodes,
  flowEdges,
  onNodeClick,
  hasOwnerFilter,
}: {
  live: boolean;
  flowNodes: (AgentFlowNode | AgentParentFlowNode)[];
  flowEdges: Edge[];
  onNodeClick: NodeMouseHandler;
  hasOwnerFilter: boolean;
}) {
  const { fitView } = useReactFlow();

  // #159: React Flow must own node/edge changes for interactivity. Without
  // onNodesChange the canvas can't apply (a) drag position changes — so nodes
  // can't be repositioned — nor (b) dimension/measurement changes — so fitView
  // has no bounds and no-ops. useNodesState/useEdgesState provide both handlers.
  const [nodes, setNodes, onNodesChange] = useNodesState(flowNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(flowEdges);

  // Re-sync from upstream when the incoming graph changes (live stream + owner
  // filter). Dragging is disabled while live (nodesDraggable={!live} below) so a
  // mid-run update never wipes a manual layout; on a completed session the graph
  // is stable, so dragged positions stick. Dimensions stay measured either way,
  // so fitView always works.
  useEffect(() => {
    setNodes(flowNodes);
  }, [flowNodes, setNodes]);
  useEffect(() => {
    setEdges(flowEdges);
  }, [flowEdges, setEdges]);

  return (
    <>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodesDraggable={!live}
        nodeTypes={nodeTypes}
        onNodeClick={onNodeClick}
        fitView
        fitViewOptions={{ padding: 0.25 }}
        minZoom={0.3}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        zoomOnScroll={false}
        zoomOnPinch={true}
        panOnScroll={false}
        preventScrolling={false}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#27272a" />
        <Controls
          showInteractive={false}
          className="!bg-zinc-900 !border-zinc-800 [&>button]:!bg-zinc-900 [&>button]:!border-zinc-800 [&>button]:!text-zinc-300 [&>button:hover]:!bg-zinc-800"
        />
        {/* US-9 SC-8: MiniMap — node color tracks owner bucket so dimming is visible there too */}
        <MiniMap
          nodeColor={miniMapNodeColor}
          nodeStrokeWidth={0}
          maskColor="rgba(15,15,15,0.7)"
          style={{
            background: "#18181b",
            border: "1px solid #27272a",
            borderRadius: "4px",
          }}
          className={`transition-opacity duration-200 ${
            hasOwnerFilter ? "opacity-100" : "opacity-40 hover:opacity-90"
          }`}
        />
      </ReactFlow>

      {/* Reset view — hover-revealed top-right */}
      <div className="absolute top-2 right-2 z-10">
        <button
          onClick={() => fitView({ padding: 0.25, duration: 300 })}
          title="Reset view"
          aria-label="Reset canvas view"
          className="
            opacity-0 group-hover/canvas:opacity-100 transition-opacity duration-150
            text-[10px] text-zinc-400 hover:text-zinc-200
            bg-zinc-900/80 hover:bg-zinc-800 border border-zinc-700
            rounded px-2 py-1 backdrop-blur-sm
          "
        >
          ⤢ Fit
        </button>
      </div>

      {live && (
        <div
          className="absolute bottom-3 left-3 z-10 flex items-center gap-1.5 px-2 py-1 rounded-full bg-zinc-900/90 border border-zinc-800 text-[10px] text-zinc-400 backdrop-blur-sm"
          role="status"
          aria-live="polite"
        >
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-blue-400 animate-throb-dot" aria-hidden="true" />
          Live
        </div>
      )}
    </>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export function AgentDagCanvas({ dag, live, initialSelectedNodeId, onInitialNodeConsumed, markers, ownerFilter }: AgentDagCanvasProps) {
  const router = useRouter();
  const [selectedNode, setSelectedNode] = useState<AgentNodeData | null>(null);
  const [rollupMode, setRollupMode] = useState<RollupMode>("self");

  // Apply cross-link: auto-select the node when the canvas mounts with a pending id
  useEffect(() => {
    if (!initialSelectedNodeId) return;
    const target = dag.nodes.find((n) => n.id === initialSelectedNodeId) ?? null;
    if (target) setSelectedNode(target);
    onInitialNodeConsumed?.();
  }, [initialSelectedNodeId, dag.nodes, onInitialNodeConsumed]);

  useSessionStream({
    sessionId: live ? dag.sessionId : null,
    onEvent: useCallback(() => { router.refresh(); }, [router]),
  });

  const positions = useMemo(() => computeLayout(dag.nodes), [dag.nodes]);

  const handleNodeSelect = useCallback(
    (id: string) => {
      const nodeData = dag.nodes.find((n) => n.id === id) ?? null;
      setSelectedNode((prev) => (prev?.id === nodeData?.id ? null : nodeData));
    },
    [dag.nodes],
  );

  // US-9: derive owner buckets present in the DAG (memoised — stable across re-renders)
  const ownerBuckets = useMemo(() => dagOwnerBuckets(dag.nodes), [dag.nodes]);
  const hasOwnerFilter = ownerFilter ? ownerFilter.selected !== null : false;

  // Inclusive rollup: parent cost = own cost + sum of direct children.
  // Only computed when mode is "inclusive"; undefined = not active.
  const inclusiveCostMap = useMemo(
    () => (rollupMode === "inclusive" ? buildInclusiveCostMap(dag.nodes) : undefined),
    [rollupMode, dag.nodes],
  );

  // Only surface the Self/Incl toggle when inclusive cost ACTUALLY differs from self
  // somewhere — i.e. some parent has separate child NODES carrying their own cost.
  // When sub-agents are embedded (no cost-bearing child nodes) self === inclusive
  // everywhere, so the toggle does nothing and is hidden to avoid confusion.
  const hasMeaningfulRollup = useMemo(() => {
    const m = buildInclusiveCostMap(dag.nodes);
    const byId = new Map(dag.nodes.map((n) => [n.id, n]));
    for (const [id, incl] of m) {
      if (incl !== (byId.get(id)?.costUsd ?? null)) return true;
    }
    return false;
  }, [dag.nodes]);

  const flowNodes: (AgentFlowNode | AgentParentFlowNode)[] = useMemo(
    () =>
      dag.nodes.map((node) => {
        const pos = positions.get(node.id) ?? { x: 0, y: 0 };
        const isSelected = selectedNode?.id === node.id;
        const isParent = node.childNodeIds.length > 0;
        const isChild = node.parentNodeId !== null;

        // US-9 dim-not-hide: nodes not matching the active filter get reduced opacity.
        // Ghost-span guard: owner bucket absence (null/"") = treat as not-dimmed.
        const isDimmed = ownerFilter
          ? ownerFilter.isDimmed(node.ownerBucket as OwnerBucket | null | undefined)
          : false;
        const dimStyle = isDimmed ? { opacity: 0.25 } : undefined;

        if (isParent) {
          // Parent group node — sized to contain children.
          // In inclusive mode, override costUsd with the pre-computed inclusive sum.
          const inclusiveCost = inclusiveCostMap?.get(node.id);
          const nodeData = inclusiveCost !== undefined
            ? { ...node, costUsd: inclusiveCost }
            : node;
          return {
            id: node.id,
            type: "agentParentNode" as const,
            position: { x: pos.x, y: pos.y },
            style: { width: pos.width ?? NODE_WIDTH, height: pos.height ?? NODE_HEIGHT, ...dimStyle },
            data: { ...nodeData, onSelect: handleNodeSelect } as AgentParentFlowNode["data"],
            draggable: true,
            selectable: true,
            className: isSelected ? "ring-1 ring-zinc-500 rounded-md" : "",
          } satisfies AgentParentFlowNode;
        }

        if (isChild) {
          // Child node — positioned relative to parent, bounded inside
          return {
            id: node.id,
            type: "agentNode" as const,
            position: { x: pos.x, y: pos.y },
            parentId: node.parentNodeId!,
            extent: "parent" as const,
            style: { width: pos.width ?? CHILD_WIDTH, height: pos.height ?? CHILD_HEIGHT, ...dimStyle },
            data: { ...node, onSelect: handleNodeSelect } as AgentFlowNode["data"],
            draggable: false,
            selectable: true,
            className: isSelected ? "ring-1 ring-zinc-500 rounded-md" : "",
          } satisfies AgentFlowNode;
        }

        // Standalone top-level node (no parent, no children)
        return {
          id: node.id,
          type: "agentNode" as const,
          position: { x: pos.x, y: pos.y },
          style: dimStyle,
          data: { ...node, onSelect: handleNodeSelect } as AgentFlowNode["data"],
          draggable: true,
          selectable: true,
          className: isSelected ? "ring-1 ring-zinc-500 rounded-md" : "",
        } satisfies AgentFlowNode;
      }),
    [dag.nodes, positions, selectedNode, handleNodeSelect, ownerFilter, inclusiveCostMap],
  );

  const nodeParentMap = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const n of dag.nodes) m.set(n.id, n.parentNodeId);
    return m;
  }, [dag.nodes]);

  const flowEdges: Edge[] = useMemo(
    () =>
      dag.edges.map((edge) => {
        const fromParent = nodeParentMap.get(edge.from) ?? null;
        const toParent = nodeParentMap.get(edge.to) ?? null;
        // Within-parent edge: both nodes share the same non-null parent
        const isChildEdge = fromParent !== null && fromParent === toParent;
        return {
          id: `${edge.from}→${edge.to}`,
          source: edge.from,
          target: edge.to,
          animated: live,
          style: isChildEdge
            ? { stroke: "#71717a", strokeWidth: 1, strokeOpacity: 0.7 }
            : { stroke: "#71717a", strokeWidth: 1.5 },
          markerEnd: isChildEdge
            ? { type: MarkerType.ArrowClosed, color: "#71717a", width: 12, height: 12 }
            : { type: MarkerType.ArrowClosed, color: "#71717a", width: 16, height: 16 },
        };
      }),
    [dag.edges, live, nodeParentMap],
  );

  const onNodeClick: NodeMouseHandler = useCallback(
    (_event, rfNode) => {
      const nodeData = dag.nodes.find((n) => n.id === rfNode.id) ?? null;
      // Toggle: clicking the selected node closes the pane
      setSelectedNode((prev) => (prev?.id === nodeData?.id ? null : nodeData));
    },
    [dag.nodes],
  );

  const closePane = useCallback(() => setSelectedNode(null), []);
  const paneOpen = selectedNode !== null;

  return (
    <div className="space-y-3">
      <PhaseHeader phases={dag.phases} />

      {/* Toolbar row: owner-filter chip bar (US-9) + self/inclusive rollup toggle */}
      <div className="flex items-center gap-3 flex-wrap">
        {/* US-9: owner-filter chip bar — only shown when the DAG has owner-attributed nodes */}
        {ownerFilter && ownerBuckets.length > 0 && (
          <OwnerFilterChipBar buckets={ownerBuckets} ownerFilter={ownerFilter} />
        )}

        {/* Self / inclusive cost rollup toggle — only when inclusive differs from self */}
        {hasMeaningfulRollup && (
        <div className="ml-auto flex items-center gap-1 flex-shrink-0" role="group" aria-label="Cost rollup mode">
          <span className="text-[9px] font-semibold text-zinc-500 uppercase tracking-[0.15em] mr-1">
            Cost
          </span>
          <button
            onClick={() => setRollupMode("self")}
            aria-pressed={rollupMode === "self"}
            aria-label="Self cost: show each node's own cost only"
            className={`
              px-2 py-0.5 rounded-l border text-[10px] font-medium transition-colors
              ${rollupMode === "self"
                ? "bg-zinc-700 text-zinc-100 border-zinc-600"
                : "bg-zinc-900 text-zinc-500 border-zinc-800 hover:bg-zinc-800 hover:text-zinc-300"
              }
            `}
          >
            Self
          </button>
          <button
            onClick={() => setRollupMode("inclusive")}
            aria-pressed={rollupMode === "inclusive"}
            aria-label="Inclusive cost: parent nodes show own cost plus children"
            title="Parent node cost includes all direct child agent costs"
            className={`
              px-2 py-0.5 rounded-r border-t border-r border-b text-[10px] font-medium transition-colors
              ${rollupMode === "inclusive"
                ? "bg-zinc-700 text-zinc-100 border-zinc-600"
                : "bg-zinc-900 text-zinc-500 border-zinc-800 hover:bg-zinc-800 hover:text-zinc-300"
              }
            `}
          >
            Incl.
          </button>
        </div>
        )}
      </div>

      <div
        className={`grid gap-3 items-start transition-[grid-template-columns] duration-200 ease-out ${
          paneOpen ? "grid-cols-[1fr_min(420px,40vw)]" : "grid-cols-[1fr_0fr]"
        }`}
      >
        {/* Canvas — fixed height; zoom controls stay anchored at its bottom regardless of pane state */}
        <div
          className="relative group/canvas rounded-md border border-zinc-800 bg-zinc-950 overflow-hidden"
          style={{ height: "520px" }}
          data-testid="agent-dag-canvas"
        >
          {/* T16: Marker glyph overlay — arth.marker.label spans rendered as amber diamonds */}
          {markers && markers.length > 0 && (
            <div
              className="absolute top-2 left-2 z-20 flex flex-col gap-1 max-h-36 overflow-y-auto"
              aria-label="Session markers"
              data-testid="marker-overlay"
            >
              {markers.map((m, i) => (
                <div
                  key={`${m.label}-${i}`}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-sm bg-zinc-900/90 border border-amber-500/30 text-[10px] backdrop-blur-sm"
                  title={`Marker: ${m.label} at ${new Date(m.timestamp).toLocaleTimeString()}`}
                  data-testid="marker-glyph"
                >
                  <span className="text-amber-400 text-[10px]" aria-hidden="true">◆</span>
                  <span className="text-amber-300 font-mono max-w-[140px] truncate">{m.label}</span>
                  <span className="text-zinc-600 tabular-nums flex-shrink-0">
                    {new Date(m.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                </div>
              ))}
            </div>
          )}
          {dag.nodes.length === 0 ? (
            <div className="flex items-center justify-center h-full" style={{ minHeight: "520px" }}>
              <p className="text-xs text-zinc-400">No agents recorded for this session.</p>
            </div>
          ) : (
            <ReactFlowProvider>
              <InnerCanvas
                live={live}
                flowNodes={flowNodes}
                flowEdges={flowEdges}
                onNodeClick={onNodeClick}
                hasOwnerFilter={hasOwnerFilter}
              />
            </ReactFlowProvider>
          )}
        </div>

        {/* Right pane: scrolls inside its own height so it doesn't stretch the canvas / zoom controls */}
        <div
          className={`transition-opacity duration-200 overflow-y-auto ${
            paneOpen ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
          style={{ height: "520px" }}
        >
          {paneOpen ? (
            <AgentDetailPane node={selectedNode} onClose={closePane} insights={dag.insights} />
          ) : (
            <SessionSummary dag={dag} />
          )}
        </div>
      </div>
    </div>
  );
}
