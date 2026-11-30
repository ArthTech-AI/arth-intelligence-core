"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import type { AgentNode as AgentNodeData, NodeKind } from "@/lib/queries-agent-dag";
import { formatCost, OwnerBadge } from "./agent-node";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

export type AgentParentNodeRecord = AgentNodeData & Record<string, unknown> & {
  onSelect?: (id: string) => void;
};
export type AgentParentFlowNode = Node<AgentParentNodeRecord, "agentParentNode">;
export type AgentParentNodeProps = NodeProps<AgentParentFlowNode>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const STATUS_ICON: Record<AgentNodeData["status"], string> = {
  done:    "✓",
  active:  "◉",
  pending: "○",
  error:   "✕",
};

const STATUS_ICON_COLOR: Record<AgentNodeData["status"], string> = {
  done:    "text-emerald-400",
  active:  "text-blue-400",
  pending: "text-zinc-600",
  error:   "text-red-400",
};

const STATUS_BORDER: Record<AgentNodeData["status"], string> = {
  done:    "border-emerald-500/40",
  active:  "border-blue-400/40",
  pending: "border-zinc-700/60",
  error:   "border-red-500/40",
};

// Kind badge config — reuses same structure as agent-node.tsx
const KIND_BADGE: Record<NodeKind, { icon: string; classes: string; label: string }> = {
  "toolkit-skill": { icon: "⚙",  classes: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20", label: "Skill"   },
  "claude-skill":  { icon: "⚡", classes: "text-sky-400 bg-sky-500/10 border-sky-500/20",             label: "Skill"   },
  "third-party":   { icon: "◆",  classes: "text-amber-300 bg-amber-500/10 border-amber-500/25",       label: "3rd Party" },
  "agent":         { icon: "◈",  classes: "text-violet-400 bg-violet-500/10 border-violet-500/20",    label: "Agent"   },
  "naked":         { icon: "◌",  classes: "text-zinc-400 bg-zinc-800 border-zinc-700",                label: "Session" },
};

// ─── Component ────────────────────────────────────────────────────────────────

export const AgentParentNode = memo(function AgentParentNode({ data }: AgentParentNodeProps) {
  const borderClass = STATUS_BORDER[data.status];
  const kindBadge = KIND_BADGE[data.kind];
  const childCount = data.childNodeIds?.length ?? 0;

  return (
    <div
      data-testid={`agent-parent-node-${data.id}`}
      role="group"
      aria-label={`Parent skill: ${data.label}, contains ${childCount} child agent${childCount !== 1 ? "s" : ""}`}
      className={`
        w-full h-full rounded-md border-dashed border bg-zinc-900/30
        ${borderClass}
      `}
      style={{ padding: "16px" }}
    >
      {/* Incoming edge handle */}
      <Handle
        type="target"
        position={Position.Left}
        className="!bg-zinc-600 !border-zinc-500 !w-2 !h-2"
      />

      {/* Header row */}
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {/* Step badge */}
          <span
            className="inline-flex items-center justify-center h-4 min-w-4 px-1 rounded-sm bg-indigo-500/15 border border-indigo-500/40 text-[10px] font-bold text-indigo-300 tabular-nums flex-shrink-0"
            aria-label={`Step ${data.order} in execution order`}
            title={`Step ${data.order} in execution order`}
          >
            {data.order}
          </span>
          {/* Kind badge */}
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-medium ${kindBadge.classes}`}
            aria-label={`Kind: ${data.kind}`}
          >
            <span aria-hidden="true">{kindBadge.icon}</span>
            {kindBadge.label}
          </span>
          {/* Owner badge — color + text + shape/icon (SC-9 a11y-redundant) */}
          {data.ownerBucket !== null && data.ownerBucket !== undefined && data.kind !== "third-party" && (
            <OwnerBadge bucket={data.ownerBucket} />
          )}
          {/* Label */}
          <span className="text-[13px] font-semibold text-zinc-100 truncate">
            {data.label}
          </span>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {/* Child count chip */}
          <span className="text-[10px] text-zinc-400 bg-zinc-800/60 border border-zinc-700/50 rounded px-1.5 py-0.5 tabular-nums">
            ({childCount})
          </span>
          {/* Status icon */}
          <span
            className={`text-[11px] font-bold ${STATUS_ICON_COLOR[data.status]}`}
            aria-label={`Status: ${data.status}`}
          >
            {STATUS_ICON[data.status]}
          </span>
        </div>
      </div>

      {/* Metadata row */}
      <div className="flex items-center gap-2 text-[10px] text-zinc-400 tabular-nums mb-3">
        <span>{formatDuration(data.durationMs)}</span>
        <span className="text-zinc-700">·</span>
        <span><LegacyCost>{formatCost(data.costUsd)}</LegacyCost></span>
      </div>

      {/* Children render inside this container via React Flow parentId.
          This transparent area is the body — React Flow places child nodes here. */}
      <div
        className="relative"
        aria-hidden="true"
        style={{ flex: 1 }}
      />

      {/* Outgoing edge handle */}
      <Handle
        type="source"
        position={Position.Right}
        className="!bg-zinc-600 !border-zinc-500 !w-2 !h-2"
      />
    </div>
  );
});
