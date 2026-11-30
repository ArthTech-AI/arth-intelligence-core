"use client";

import { memo, useState } from "react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import type { AgentNode as AgentNodeData, NodeKind } from "@/lib/queries-agent-dag";
import { summarizeMoves } from "@/lib/interpret-unit";
import { OWNER_BUCKET_STYLE, OWNER_BUCKET_LABEL } from "@/lib/use-owner-filter";
import type { OwnerBucket } from "@/lib/queries-cost-rollup";
import { formatCost as _sharedFormatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

// @xyflow/react requires data extends Record<string, unknown>
export type AgentNodeRecord = AgentNodeData & Record<string, unknown> & {
  onSelect?: (id: string) => void;
};
export type AgentFlowNode = Node<AgentNodeRecord, "agentNode">;

export type AgentNodeProps = NodeProps<AgentFlowNode>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** EC-4: zero-cost primitives render "<$0.01" — never "$0.000". */
export function formatCost(usd: number | null): string {
  if (usd === null) return "—";
  if (usd <= 0) return "<$0.01"; // EC-4: true zero and sub-cent both show <$0.01
  return _sharedFormatCost(usd);
}

const STATUS_BORDER: Record<AgentNodeData["status"], string> = {
  done:    "border-emerald-500/70",
  active:  "border-blue-400/70 shadow-blue-500/20 shadow-lg",
  pending: "border-zinc-700",
  error:   "border-red-500/70",
};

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

// ─── Owner palette — deuteranopia-safe (color + text label + shape/icon) ─────
// Canonical palette lives in use-owner-filter.ts (OWNER_BUCKET_STYLE).
// Model is NEVER a color channel — only owner uses color (SC-9).

/** Owner border override (replaces STATUS_BORDER when ownerBucket is known). */
const OWNER_BORDER_CLASS: Record<OwnerBucket, string> = {
  TK:  "border-blue-500/50",
  CC:  "border-violet-500/50",
  "3P": "border-amber-500/50",
  UC:  "border-cyan-500/50",
  DC:  "border-green-500/50",
  "?": "border-zinc-600/50",
};

// Kind badge config — icon char + Tailwind color classes
const KIND_BADGE: Record<NodeKind, { icon: string; classes: string; label: string }> = {
  "toolkit-skill": { icon: "⚙",  classes: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20", label: "Skill"   },
  "claude-skill":  { icon: "⚡", classes: "text-sky-400 bg-sky-500/10 border-sky-500/20",             label: "Skill"   },
  "third-party":   { icon: "◆",  classes: "text-amber-300 bg-amber-500/10 border-amber-500/25",       label: "3rd Party" },
  "agent":         { icon: "◈",  classes: "text-violet-400 bg-violet-500/10 border-violet-500/20",    label: "Agent"   },
  "naked":         { icon: "◌",  classes: "text-zinc-400 bg-zinc-800 border-zinc-700",                label: "Session" },
};

// EC-5: show first N per-model rows inline; "+K more" expander for the rest.
const PER_MODEL_INLINE_LIMIT = 2;

// ─── Sub-components ───────────────────────────────────────────────────────────

/**
 * Owner badge: color + text label + shape/icon (a11y-redundant per SC-9).
 * Uses OWNER_BUCKET_STYLE from use-owner-filter.ts as the single palette source.
 * Model name is never a color — only the owner bucket drives color.
 */
export function OwnerBadge({ bucket }: { bucket: string }) {
  const validBucket = (bucket in OWNER_BUCKET_STYLE ? bucket : "?") as OwnerBucket;
  const style = OWNER_BUCKET_STYLE[validBucket];
  const label = OWNER_BUCKET_LABEL[validBucket] ?? bucket;
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-bold font-mono ${style.badge}`}
      aria-label={`Owner: ${label}`}
      title={`Owner bucket: ${label}`}
    >
      <span aria-hidden="true">{style.icon}</span>
      {bucket}
    </span>
  );
}

/** Per-model cost rows with EC-5 "+N more" expander. Model name is always text — never colored. */
function PerModelBreakdown({ perModelCost }: { perModelCost: NonNullable<AgentNodeData["perModelCost"]> }) {
  const [expanded, setExpanded] = useState(false);

  if (perModelCost.length === 0) return null;

  const visible = expanded ? perModelCost : perModelCost.slice(0, PER_MODEL_INLINE_LIMIT);
  const hiddenCount = perModelCost.length - PER_MODEL_INLINE_LIMIT;

  return (
    <div className="mt-1.5 pt-1.5 border-t border-zinc-800 space-y-0.5">
      {visible.map((entry, i) => (
        <div key={`${entry.modelTier ?? "null"}-${i}`} className="flex items-center justify-between gap-1">
          <span className="text-[9px] text-zinc-400 font-mono truncate">
            {entry.modelTier ?? "unknown"}
          </span>
          <span className="text-[9px] text-zinc-300 font-mono tabular-nums flex-shrink-0">
            <LegacyCost>{formatCost(entry.costUsd)}</LegacyCost>
          </span>
        </div>
      ))}
      {!expanded && hiddenCount > 0 && (
        <button
          onClick={(e) => { e.stopPropagation(); setExpanded(true); }}
          className="text-[9px] text-blue-400 hover:text-blue-300 transition-colors cursor-pointer"
          aria-label={`Show ${hiddenCount} more model${hiddenCount === 1 ? "" : "s"}`}
        >
          +{hiddenCount} more
        </button>
      )}
      {expanded && perModelCost.length > PER_MODEL_INLINE_LIMIT && (
        <button
          onClick={(e) => { e.stopPropagation(); setExpanded(false); }}
          className="text-[9px] text-zinc-500 hover:text-zinc-400 transition-colors cursor-pointer"
          aria-label="Collapse model breakdown"
        >
          show less
        </button>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export const AgentNode = memo(function AgentNode({ data }: AgentNodeProps) {
  const ownerBucket = data.ownerBucket;
  // Suppress the owner badge when it's redundant with the kind badge: a
  // third-party node already reads "◆ 3rd Party", so a separate "◆ 3P" owner
  // badge is duplicative noise.
  const hasOwner = ownerBucket !== null && ownerBucket !== undefined && data.kind !== "third-party";

  // Owner overrides status border when owner data is present
  const safeOwnerBucket = (ownerBucket as OwnerBucket | null | undefined);
  const borderClass = hasOwner && safeOwnerBucket && safeOwnerBucket in OWNER_BORDER_CLASS
    ? (OWNER_BORDER_CLASS[safeOwnerBucket] ?? STATUS_BORDER[data.status])
    : STATUS_BORDER[data.status];

  const isActive = data.status === "active";
  const kindBadge = KIND_BADGE[data.kind];
  // Human-readable "what it did" — the top 2 categorised moves (e.g.
  // "Coordinated a sub-agent team · Explored the codebase"), NOT raw tool counts.
  // Uses the same shared interpreter as the detail pane so language never drifts.
  const moves = data.toolCounts?.length ? summarizeMoves(data.toolCounts) : [];
  const toolRollup = moves.length > 0
    ? moves.slice(0, 2).map((m) => m.label).join(" · ")
    : null;

  const hasPerModel = data.perModelCost !== null && data.perModelCost !== undefined && data.perModelCost.length > 0;

  return (
    <div
      data-testid={`agent-node-${data.id}`}
      title="Click to inspect"
      aria-label={`Inspect ${data.label}${hasOwner && safeOwnerBucket ? `, owner: ${OWNER_BUCKET_LABEL[safeOwnerBucket] ?? ownerBucket}` : ""}`}
      className={`
        group/node w-48 rounded-md border bg-zinc-900 px-3 py-2.5 text-left
        cursor-pointer transition-all duration-300
        hover:border-zinc-500
        ${borderClass}
        ${isActive ? "animate-pulse-border" : ""}
        ${ownerBucket === "?" ? "border-dashed" : ""}
      `}
    >
      {/* Target handle (incoming edges) */}
      <Handle
        type="target"
        position={Position.Left}
        className="!bg-zinc-600 !border-zinc-500 !w-2 !h-2"
      />

      {/* Kind badge + status icon + inspect glyph row */}
      <div className="flex items-center justify-between gap-1 mb-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="inline-flex items-center justify-center h-4 min-w-4 px-1 rounded-sm bg-indigo-500/15 border border-indigo-500/40 text-[10px] font-bold text-indigo-300 tabular-nums flex-shrink-0"
            aria-label={`Step ${data.order} in execution order`}
            title={`Step ${data.order} in execution order`}
          >
            {data.order}
          </span>
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-medium ${kindBadge.classes}`}
            aria-label={`Kind: ${data.kind}`}
          >
            <span aria-hidden="true">{kindBadge.icon}</span>
            {kindBadge.label}
          </span>
          {/* Owner badge — color + text + shape/icon (SC-9 a11y-redundant) */}
          {hasOwner && <OwnerBadge bucket={ownerBucket!} />}
        </div>
        <div className="flex items-center gap-1">
          {/* Inspect glyph — visible on hover only */}
          <span
            className="text-[10px] text-zinc-600 opacity-0 group-hover/node:opacity-100 transition-opacity duration-100"
            aria-hidden="true"
            title="Click to inspect"
          >
            ⊞
          </span>
          <span
            className={`text-[11px] font-bold flex-shrink-0 ${STATUS_ICON_COLOR[data.status]}`}
            aria-label={`Status: ${data.status}`}
          >
            {STATUS_ICON[data.status]}
          </span>
        </div>
      </div>

      {/* Title — children of a parent group use lighter weight to keep parent header dominant */}
      <div
        className={`text-xs ${data.parentNodeId ? "font-medium" : "font-semibold"} text-zinc-100 leading-tight truncate mb-0.5`}
      >
        {data.label}
      </div>

      {/* Slug subtitle — only when it adds info beyond the title. The label is
          just the capitalized slug for skills/agents (Onboard/onboard), and the
          kind badge already conveys naked/3rd-party, so the subtitle would be
          pure redundancy in those cases. */}
      {data.slug.toLowerCase() !== data.label.toLowerCase() && data.kind !== "naked" && (
        <div className="text-[10px] text-zinc-400 truncate mb-2">
          {data.slug}
        </div>
      )}

      {/* Stats */}
      <div className="space-y-0.5 mb-1.5">
        <div className="text-[10px] text-zinc-400 tabular-nums">
          {formatDuration(data.durationMs)}
        </div>
        <div className="text-[10px] text-zinc-400 tabular-nums">
          <LegacyCost>{formatCost(data.costUsd)}</LegacyCost>
        </div>
      </div>

      {/* Per-model cost breakdown (EC-5: +N more expander) — model name is text-only, never colored */}
      {hasPerModel && <PerModelBreakdown perModelCost={data.perModelCost!} />}

      {/* Tool rollup */}
      {toolRollup && (
        <div className="text-[9px] text-zinc-400 leading-tight break-words mt-1">
          {toolRollup}
        </div>
      )}

      {/* Source handle (outgoing edges) */}
      <Handle
        type="source"
        position={Position.Right}
        className="!bg-zinc-600 !border-zinc-500 !w-2 !h-2"
      />
    </div>
  );
});
