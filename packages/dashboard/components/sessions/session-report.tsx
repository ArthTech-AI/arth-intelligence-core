import { useState } from "react";
import type { SessionAgentDag, AgentNode, NodeKind, SessionInsight } from "@/lib/queries-agent-dag";
import type { OwnerFilterContext } from "@/lib/use-owner-filter";
import { OWNER_BUCKET_STYLE, OWNER_BUCKET_LABEL } from "@/lib/use-owner-filter";
import type { OwnerBucket } from "@/lib/queries-cost-rollup";
import { NodeReport } from "./node-report";
import { UnitNarrative } from "./unit-narrative";
import { summarizeMoves } from "@/lib/interpret-unit";
import { composeStoryLine } from "@/lib/compose-story-line";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SessionReportProps {
  dag: SessionAgentDag;
  /** Called to switch to DAG view and select a node */
  onOpenInDag: (nodeId: string) => void;
  /** US-9: shared owner-filter state — dims non-matching trace rows */
  ownerFilter?: OwnerFilterContext;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms === 0) return "instant";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function formatCost(usd: number | null): string {
  if (usd === null) return "—";
  return _formatCost(usd);
}

function formatNumber(n: number): string {
  return n.toLocaleString();
}

const OUTCOME_ICON: Record<AgentNode["status"], string> = {
  done:    "✓",
  error:   "✕",
  active:  "◐",
  pending: "○",
};

const OUTCOME_COLOR: Record<AgentNode["status"], string> = {
  done:    "text-emerald-400",
  error:   "text-red-400",
  active:  "text-blue-400",
  pending: "text-zinc-400",
};

function nodeInsights(node: AgentNode, insights: SessionInsight[]): SessionInsight[] {
  const id = node.id.toLowerCase();
  const label = node.label.toLowerCase();
  return insights.filter(
    (ins) =>
      ins.description.toLowerCase().includes(id) ||
      ins.description.toLowerCase().includes(label) ||
      ins.title.toLowerCase().includes(label),
  );
}

// ─── Section ──────────────────────────────────────────────────────────────────

function RSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h4 className="text-[9px] font-semibold text-zinc-400 uppercase tracking-[0.18em]">{label}</h4>
      {children}
    </div>
  );
}

// ─── Narrative helpers ────────────────────────────────────────────────────────

function AskOutcomeRows({ node }: { node: AgentNode }) {
  const ask = node.userPromptText ?? node.taskSubject ?? null;
  const outcome = node.responseText ?? node.assistantText ?? node.outcomeSummary ?? null;
  const askIsLong = !!ask && ask.length > 90;
  const outcomeIsLong = !!outcome && outcome.length > 90;
  const pl = "pl-7";

  return (
    <>
      {/* ASK row */}
      <div className={`flex items-baseline gap-2 text-[12px] ${pl}`}>
        <span className="text-[10px] text-zinc-500 uppercase tracking-wider w-12 flex-shrink-0">Ask</span>
        {ask ? (
          askIsLong ? (
            <details className="flex-1 min-w-0 group">
              <summary className="text-zinc-200 cursor-pointer list-none">
                <span className="line-clamp-1 group-open:hidden">"{ask}"</span>
                <span className="hidden group-open:inline whitespace-pre-wrap">"{ask}"</span>
                <span className="text-[10px] text-indigo-400 ml-2 group-open:hidden">show more</span>
                <span className="text-[10px] text-indigo-400 ml-2 hidden group-open:inline">show less</span>
              </summary>
            </details>
          ) : (
            <span className="flex-1 min-w-0 text-zinc-200">"{ask}"</span>
          )
        ) : (
          <span className="flex-1 min-w-0 text-zinc-600 italic">(no ask captured)</span>
        )}
      </div>

      {/* OUTCOME row */}
      <div className={`flex items-baseline gap-2 text-[12px] ${pl} mt-0.5`}>
        <span className="text-[10px] text-zinc-500 uppercase tracking-wider w-12 flex-shrink-0">Outcome</span>
        {outcome ? (
          outcomeIsLong ? (
            <details className="flex-1 min-w-0 group">
              <summary className="text-zinc-200 cursor-pointer list-none">
                <span className="line-clamp-1 group-open:hidden">{outcome}</span>
                <span className="hidden group-open:inline whitespace-pre-wrap">{outcome}</span>
                <span className="text-[10px] text-indigo-400 ml-2 group-open:hidden">show more</span>
                <span className="text-[10px] text-indigo-400 ml-2 hidden group-open:inline">show less</span>
              </summary>
            </details>
          ) : (
            <span className="flex-1 min-w-0 text-zinc-200">{outcome}</span>
          )
        ) : (
          <span className="flex-1 min-w-0 text-zinc-600 italic">(no outcome recorded)</span>
        )}
      </div>
    </>
  );
}

function NarrativeList({ dag }: { dag: SessionAgentDag }) {
  // Build a node lookup map
  const nodeById = new Map<string, AgentNode>();
  for (const n of dag.nodes) nodeById.set(n.id, n);

  // Walk only top-level nodes (parentNodeId === null)
  const topLevel = dag.nodes.filter((n) => n.parentNodeId === null);
  let topIdx = 0;

  return (
    <ol className="space-y-1.5">
      {topLevel.map((node) => {
        topIdx++;
        const stepNum = topIdx;
        const hasChildren = node.childNodeIds.length > 0;
        const icon = OUTCOME_ICON[node.status];
        const color = OUTCOME_COLOR[node.status];
        const hasWarning = node.toolErrorCount > 0 && node.status === "done";
        const tools = summarizeMoves(node.toolCounts).slice(0, 2).map((m) => m.label).join(" · ");

        if (hasChildren) {
          const childCount = node.childNodeIds.length;
          return (
            <li key={node.id} data-testid={`narrative-parent-${node.id}`}>
              <details open className="rounded border border-zinc-700/60 bg-zinc-900/40">
                {/* Parent summary row */}
                <summary className="cursor-pointer list-none px-2.5 py-1.5 select-none">
                  <div className="flex items-baseline gap-2 text-[12px]">
                    <span className="text-zinc-500 tabular-nums flex-shrink-0 w-5 text-right">{stepNum}.</span>
                    <span className="text-zinc-100 font-medium flex-shrink-0 truncate max-w-[180px]">
                      {node.label}
                    </span>
                    <span className="text-[10px] text-zinc-500 flex-shrink-0">{node.kind}</span>
                    <span className={`flex-shrink-0 w-4 ${color} text-[11px]`} aria-hidden="true">
                      {hasWarning ? "⚠" : icon}
                    </span>
                    {hasWarning && (
                      <span className="text-[10px] text-amber-400">
                        {node.toolErrorCount} tool error{node.toolErrorCount !== 1 ? "s" : ""}
                      </span>
                    )}
                    {/* Child count chip — parenthesized format matches DAG parent node */}
                    <span
                      className="text-[10px] text-zinc-400 bg-zinc-800/60 border border-zinc-700/50 rounded px-1.5 py-0.5 tabular-nums flex-shrink-0"
                      aria-label={`${childCount} child agent${childCount !== 1 ? "s" : ""}`}
                    >
                      ({childCount})
                    </span>
                    <span className="text-[10px] text-zinc-400 tabular-nums flex-shrink-0">
                      {formatDuration(node.durationMs)}
                    </span>
                    <span className="text-[10px] text-zinc-400 tabular-nums flex-shrink-0">
                      <LegacyCost>{formatCost(node.costUsd)}</LegacyCost>
                    </span>
                    {tools && (
                      <span className="text-[10px] text-zinc-500 truncate ml-auto">{tools}</span>
                    )}
                  </div>
                </summary>

                {/* Parent's own ask/outcome */}
                <div className="px-2.5 pb-1.5">
                  <AskOutcomeRows node={node} />
                </div>

                {/* Children with 1.N sub-numbering */}
                <div
                  className="border-l border-zinc-800 ml-6 pl-4 pb-2 space-y-1.5"
                  role="list"
                  aria-label={`Child agents of ${node.label}`}
                >
                  {node.childNodeIds.map((childId) => {
                    const child = nodeById.get(childId);
                    if (!child) return null;
                    const childIcon = OUTCOME_ICON[child.status];
                    const childColor = OUTCOME_COLOR[child.status];
                    const childWarning = child.toolErrorCount > 0 && child.status === "done";
                    const childTools = summarizeMoves(child.toolCounts).slice(0, 2).map((m) => m.label).join(" · ");
                    const turnIdx = child.turnIdx ?? 0;
                    return (
                      <div
                        key={child.id}
                        className="rounded border border-zinc-800/60 bg-zinc-950/30 px-2.5 py-1.5"
                        data-testid={`narrative-child-${child.id}`}
                        role="listitem"
                        aria-posinset={turnIdx}
                        aria-setsize={childCount}
                      >
                        <div className="flex items-baseline gap-2 text-[12px] mb-1">
                          {/* Sub-numbering badge */}
                          <span
                            className="text-zinc-500 tabular-nums flex-shrink-0 text-right"
                            style={{ minWidth: "2.5rem" }}
                          >
                            {`${stepNum}.${turnIdx}`}
                          </span>
                          <span className="text-zinc-100 font-medium flex-shrink-0 truncate max-w-[160px] text-xs">
                            {child.label}
                          </span>
                          <span className="text-[10px] text-zinc-500 flex-shrink-0">{child.kind}</span>
                          <span className={`flex-shrink-0 w-4 ${childColor} text-[11px]`} aria-hidden="true">
                            {childWarning ? "⚠" : childIcon}
                          </span>
                          {childWarning && (
                            <span className="text-[10px] text-amber-400">
                              {child.toolErrorCount} tool error{child.toolErrorCount !== 1 ? "s" : ""}
                            </span>
                          )}
                          {childTools && (
                            <span className="text-[10px] text-zinc-500 truncate ml-auto">{childTools}</span>
                          )}
                        </div>
                        <AskOutcomeRows node={child} />
                      </div>
                    );
                  })}
                </div>
              </details>
            </li>
          );
        }

        // Flat (no children) — render as today
        return (
          <li key={node.id} className="rounded border border-zinc-800/60 bg-zinc-950/30 px-2.5 py-1.5" data-testid={`narrative-node-${node.id}`}>
            {/* Header row: # + label + kind + status */}
            <div className="flex items-baseline gap-2 text-[12px] mb-1">
              <span className="text-zinc-500 tabular-nums flex-shrink-0 w-5 text-right">{stepNum}.</span>
              <span className="text-zinc-100 font-medium flex-shrink-0 truncate max-w-[180px]">
                {node.label}
              </span>
              <span className="text-[10px] text-zinc-500 flex-shrink-0">{node.kind}</span>
              <span className={`flex-shrink-0 w-4 ${color} text-[11px]`} aria-hidden="true">
                {hasWarning ? "⚠" : icon}
              </span>
              {hasWarning && (
                <span className="text-[10px] text-amber-400">
                  {node.toolErrorCount} tool error{node.toolErrorCount !== 1 ? "s" : ""}
                </span>
              )}
              {tools && (
                <span className="text-[10px] text-zinc-500 truncate ml-auto">{tools}</span>
              )}
            </div>
            <AskOutcomeRows node={node} />
          </li>
        );
      })}
    </ol>
  );
}

// ─── Skill reports — hierarchical: parent containers nest their children ──────

function SkillReportRow({
  node,
  insights,
  onOpenInDag,
  nested = false,
}: {
  node: AgentNode;
  insights: SessionInsight[];
  onOpenInDag: (id: string) => void;
  nested?: boolean;
}) {
  return (
    <details className={`group/skill rounded border border-zinc-800 ${nested ? "bg-zinc-950/70" : "bg-zinc-950/50"}`}>
      <summary className="cursor-pointer list-none flex items-center justify-between gap-3 px-3 py-2.5 select-none">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`${nested ? "text-xs font-medium" : "text-[12px] font-medium"} text-zinc-200 truncate`}>
            {node.label}
          </span>
          {node.toolErrorCount > 0 && (
            <span className="text-[10px] text-amber-400 flex-shrink-0">⚠ {node.toolErrorCount}</span>
          )}
        </div>
        <div className="flex items-center gap-3 flex-shrink-0">
          <button
            onClick={(e) => {
              e.preventDefault();
              onOpenInDag(node.id);
            }}
            className="text-[10px] text-zinc-400 hover:text-zinc-200 transition-colors px-1.5 py-0.5 rounded border border-zinc-800 hover:border-zinc-700"
            title="Open in DAG view"
          >
            Open in DAG ↗
          </button>
          <span className="text-zinc-600 text-[10px] group-open/skill:hidden">▶</span>
          <span className="text-zinc-600 text-[10px] hidden group-open/skill:inline">▼</span>
        </div>
      </summary>
      <div className="px-3 pb-3 border-t border-zinc-800/60 space-y-4">
        {/* The SAME shared story format as the DAG detail pane (consistency by construction) */}
        <UnitNarrative node={node} />
        {/* Raw detail — collapsed beneath the narrative, identical to the DAG pane */}
        <details className="group/raw border-t border-zinc-900 pt-2">
          <summary className="cursor-pointer list-none flex items-center gap-2 text-[10px] font-semibold text-zinc-500 uppercase tracking-[0.18em] hover:text-zinc-300 transition-colors py-1">
            <span className="text-zinc-600 group-open/raw:rotate-90 transition-transform inline-block" aria-hidden="true">▶</span>
            Raw detail · artifacts · tools · tokens
          </summary>
          <div className="pt-3">
            <NodeReport node={node} nodeInsights={insights} />
          </div>
        </details>
      </div>
    </details>
  );
}

function SkillReportsList({
  dag,
  onOpenInDag,
}: {
  dag: SessionAgentDag;
  onOpenInDag: (id: string) => void;
}) {
  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
  const topLevel = dag.nodes.filter((n) => n.parentNodeId === null);

  return (
    <div className="space-y-2">
      {topLevel.map((node) => {
        const ni = nodeInsights(node, dag.insights);
        const hasChildren = node.childNodeIds.length > 0;

        if (!hasChildren) {
          return (
            <SkillReportRow
              key={node.id}
              node={node}
              insights={ni}
              onOpenInDag={onOpenInDag}
            />
          );
        }

        // Parent with children: render the parent as a <details>, with the parent's NodeReport
        // first and then nested child <details> rows.
        return (
          <details key={node.id} className="group/skill rounded border border-zinc-800 bg-zinc-950/50">
            <summary className="cursor-pointer list-none flex items-center justify-between gap-3 px-3 py-2.5 select-none">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[12px] font-medium text-zinc-200 truncate">{node.label}</span>
                {node.toolErrorCount > 0 && (
                  <span className="text-[10px] text-amber-400 flex-shrink-0">⚠ {node.toolErrorCount}</span>
                )}
                <span
                  className="text-[10px] text-zinc-400 bg-zinc-800/60 border border-zinc-700/50 rounded px-1.5 py-0.5 tabular-nums flex-shrink-0"
                  aria-label={`${node.childNodeIds.length} child agent${node.childNodeIds.length !== 1 ? "s" : ""}`}
                >
                  ({node.childNodeIds.length})
                </span>
              </div>
              <div className="flex items-center gap-3 flex-shrink-0">
                <button
                  onClick={(e) => {
                    e.preventDefault();
                    onOpenInDag(node.id);
                  }}
                  className="text-[10px] text-zinc-400 hover:text-zinc-200 transition-colors px-1.5 py-0.5 rounded border border-zinc-800 hover:border-zinc-700"
                  title="Open in DAG view"
                >
                  Open in DAG ↗
                </button>
                <span className="text-zinc-600 text-[10px] group-open/skill:hidden">▶</span>
                <span className="text-zinc-600 text-[10px] hidden group-open/skill:inline">▼</span>
              </div>
            </summary>

            <div className="px-3 pb-3 border-t border-zinc-800/60 space-y-3">
              {/* Parent's own story format (shared with the DAG pane) + collapsed raw */}
              <UnitNarrative node={node} />
              <details className="group/raw border-t border-zinc-900 pt-2">
                <summary className="cursor-pointer list-none flex items-center gap-2 text-[10px] font-semibold text-zinc-500 uppercase tracking-[0.18em] hover:text-zinc-300 transition-colors py-1">
                  <span className="text-zinc-600 group-open/raw:rotate-90 transition-transform inline-block" aria-hidden="true">▶</span>
                  Raw detail · artifacts · tools · tokens
                </summary>
                <div className="pt-3">
                  <NodeReport node={node} nodeInsights={ni} />
                </div>
              </details>

              {/* Children nested with a vertical guide line */}
              <div
                className="border-l border-zinc-800 ml-2 pl-3 space-y-2"
                role="list"
                aria-label={`Child agents of ${node.label}`}
              >
                {node.childNodeIds.map((childId) => {
                  const child = nodeById.get(childId);
                  if (!child) return null;
                  const childInsights = nodeInsights(child, dag.insights);
                  return (
                    <div key={child.id} role="listitem">
                      <SkillReportRow
                        node={child}
                        insights={childInsights}
                        onOpenInDag={onOpenInDag}
                        nested
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </details>
        );
      })}
    </div>
  );
}

// ─── Trace timeline (right column) — hierarchical, with waterfall pivot ──────

// ─── Owner badge (US-10) ──────────────────────────────────────────────────────

function TraceOwnerBadge({ bucket }: { bucket: OwnerBucket }) {
  const style = OWNER_BUCKET_STYLE[bucket];
  const label = OWNER_BUCKET_LABEL[bucket];
  return (
    <span
      className={`inline-flex items-center gap-0.5 px-1 py-px rounded-sm border text-[9px] font-medium ${style.badge} flex-shrink-0`}
      title={`Owner: ${label}`}
      aria-label={`Owner: ${label}`}
    >
      <span aria-hidden="true" className="text-[8px] leading-none">{style.icon}</span>
      {label}
    </span>
  );
}

// ─── Per-model breakdown pill (US-10 actual model + EC-5 "+N more") ──────────

const MAX_VISIBLE_MODELS = 2;

function ModelBreakdownPills({
  perModelCost,
}: {
  perModelCost: AgentNode["perModelCost"];
}) {
  const [expanded, setExpanded] = useState(false);

  if (!perModelCost || perModelCost.length === 0) return null;

  // Title-case helper
  function fmt(tier: string | null): string {
    if (!tier) return "Unknown";
    return tier.charAt(0).toUpperCase() + tier.slice(1);
  }

  const visible = expanded ? perModelCost : perModelCost.slice(0, MAX_VISIBLE_MODELS);
  const hiddenCount = perModelCost.length - MAX_VISIBLE_MODELS;

  return (
    <span className="inline-flex items-center gap-0.5 flex-wrap">
      {visible.map((entry, i) => (
        <span
          key={`${entry.modelTier ?? "unk"}-${i}`}
          className="inline-flex items-center px-1 py-px rounded-sm border text-[9px] font-medium text-zinc-400 bg-zinc-800 border-zinc-700"
          title={`${fmt(entry.modelTier)}: ${legacyText(formatCost(entry.costUsd))}`}
        >
          {/* Model as text only — model is NEVER the color channel (SC-9) */}
          {fmt(entry.modelTier)}
          <span className="ml-0.5 text-zinc-500 tabular-nums"><LegacyCost>{formatCost(entry.costUsd)}</LegacyCost></span>
        </span>
      ))}
      {/* EC-5: "+N more" expander when models exceed MAX_VISIBLE_MODELS */}
      {!expanded && hiddenCount > 0 && (
        <button
          onClick={() => setExpanded(true)}
          className="inline-flex items-center px-1 py-px rounded-sm border text-[9px] text-indigo-400 hover:text-indigo-300 bg-zinc-900 border-zinc-700 hover:border-indigo-500/40 transition-colors"
          aria-label={`Show ${hiddenCount} more model${hiddenCount !== 1 ? "s" : ""}`}
        >
          +{hiddenCount} more
        </button>
      )}
      {expanded && hiddenCount > 0 && (
        <button
          onClick={() => setExpanded(false)}
          className="inline-flex items-center px-1 py-px rounded-sm border text-[9px] text-zinc-500 hover:text-zinc-400 bg-zinc-900 border-zinc-700 transition-colors"
          aria-label="Show fewer models"
        >
          less
        </button>
      )}
    </span>
  );
}

const KIND_BADGE: Record<NodeKind, { icon: string; label: string; classes: string }> = {
  "toolkit-skill": { icon: "⚙",  label: "Skill",   classes: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20" },
  "claude-skill":  { icon: "⚡", label: "Skill",   classes: "text-sky-400 bg-sky-500/10 border-sky-500/20" },
  "third-party":   { icon: "◆",  label: "3rd Party", classes: "text-amber-300 bg-amber-500/10 border-amber-500/25" },
  "agent":         { icon: "◈",  label: "Agent",   classes: "text-violet-400 bg-violet-500/10 border-violet-500/20" },
  "naked":         { icon: "◌",  label: "Conv.",   classes: "text-zinc-400 bg-zinc-800 border-zinc-700" },
};

interface TraceRowProps {
  node: AgentNode;
  nested?: boolean;
  /** US-9: dims this row when its owner bucket is filtered out */
  isDimmed?: boolean;
}

function TraceRow({ node, nested = false, isDimmed = false }: TraceRowProps) {
  const badge = KIND_BADGE[node.kind];
  const story = composeStoryLine(node);
  // Suppress owner badge when redundant with a third-party kind badge (◆ 3rd Party already says it).
  const hasOwner = !!node.ownerBucket && node.kind !== "third-party";
  const hasModels = !!node.perModelCost && node.perModelCost.length > 0;

  return (
    <div
      className={`rounded border ${nested ? "border-zinc-800/60 bg-zinc-950/40" : "border-zinc-800 bg-zinc-950/50"} px-3 py-2.5 transition-opacity duration-150`}
      style={isDimmed ? { opacity: 0.25 } : undefined}
      data-testid={`trace-row-${node.id}`}
    >
      {/* Header: label + kind badge + owner badge + waterfall pivot */}
      <div className="flex items-center justify-between gap-3 mb-1">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <span className={`${nested ? "text-xs font-medium" : "text-[12px] font-medium"} text-zinc-200 truncate`}>
            {node.label}
          </span>
          <span
            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[9px] font-medium ${badge.classes} flex-shrink-0`}
            aria-label={`Kind: ${node.kind}`}
          >
            <span aria-hidden="true">{badge.icon}</span>
            {badge.label}
          </span>
          {/* US-10: owner badge — color+shape+text redundancy (SC-9) */}
          {hasOwner && (
            <TraceOwnerBadge bucket={node.ownerBucket as OwnerBucket} />
          )}
        </div>
        <a
          href={`/traces/${node.traceId}`}
          className="text-[10px] text-indigo-400 hover:text-indigo-300 transition-colors px-1.5 py-0.5 rounded border border-zinc-800 hover:border-indigo-500/40 flex-shrink-0 whitespace-nowrap"
          title="Open trace waterfall"
          data-testid={`trace-pivot-${node.id}`}
        >
          waterfall ↗
        </a>
      </div>
      {/* Metadata row: duration · cost (EC-4: <$0.01 for genuine sub-cent costs) */}
      <div className="text-[10px] text-zinc-500 tabular-nums mb-1 flex items-center gap-1 flex-wrap">
        <span>{formatDuration(node.durationMs)} · <LegacyCost>{formatCost(node.costUsd)}</LegacyCost></span>
        {/* US-10: actual resolved model breakdown from turn_cost_facts (EC-5: +N more) */}
        {hasModels && (
          <>
            <span className="text-zinc-700">·</span>
            <ModelBreakdownPills perModelCost={node.perModelCost} />
          </>
        )}
      </div>
      {/* Story line — observable activity summary */}
      <p className="text-[11px] text-zinc-400 leading-snug">{story}</p>
      {node.outcomeSummary && (
        <p className="text-[10px] text-zinc-500 mt-1 leading-snug">→ {node.outcomeSummary}</p>
      )}
    </div>
  );
}

function TraceTimelineList({
  dag,
  ownerFilter,
}: {
  dag: SessionAgentDag;
  ownerFilter?: OwnerFilterContext;
}) {
  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
  const topLevel = dag.nodes.filter((n) => n.parentNodeId === null);

  return (
    <div className="space-y-2">
      {topLevel.map((node) => {
        const isDimmed = ownerFilter
          ? ownerFilter.isDimmed(node.ownerBucket as OwnerBucket | null | undefined)
          : false;
        const hasChildren = node.childNodeIds.length > 0;
        if (!hasChildren) return <TraceRow key={node.id} node={node} isDimmed={isDimmed} />;
        return (
          <div key={node.id} className="space-y-2">
            <TraceRow node={node} isDimmed={isDimmed} />
            <div
              className="border-l border-zinc-800 ml-2 pl-3 space-y-2"
              role="list"
              aria-label={`Child agents of ${node.label}`}
            >
              {node.childNodeIds.map((cid) => {
                const child = nodeById.get(cid);
                if (!child) return null;
                const childDimmed = ownerFilter
                  ? ownerFilter.isDimmed(child.ownerBucket as OwnerBucket | null | undefined)
                  : false;
                return (
                  <div key={child.id} role="listitem" aria-posinset={child.turnIdx ?? 0} aria-setsize={node.childNodeIds.length}>
                    <TraceRow node={child} nested isDimmed={childDimmed} />
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SessionReport({ dag, onOpenInDag, ownerFilter }: SessionReportProps) {
  const hasTokens = dag.nodes.some(
    (n) =>
      n.inputTokens !== null ||
      n.outputTokens !== null ||
      n.cacheReadTokens !== null ||
      n.cacheWriteTokens !== null,
  );

  const totalInputTokens = hasTokens
    ? dag.nodes.reduce((s, n) => s + (n.inputTokens ?? 0), 0)
    : null;
  const totalOutputTokens = hasTokens
    ? dag.nodes.reduce((s, n) => s + (n.outputTokens ?? 0), 0)
    : null;
  const totalCacheRead = hasTokens
    ? dag.nodes.reduce((s, n) => s + (n.cacheReadTokens ?? 0), 0)
    : null;

  return (
    <div
      className="rounded-md border border-zinc-800 bg-zinc-900/30 p-5 space-y-6"
      data-testid="session-report"
    >
      <div>
        <h3 className="text-[10px] font-semibold text-zinc-300 uppercase tracking-[0.18em] mb-1">
          Session Report
        </h3>
        <div className="h-px bg-zinc-800" />
      </div>

      {/* TIMELINE */}
      <RSection label="Timeline">
        <div className="flex items-center gap-4 flex-wrap text-[12px]">
          <span className="text-zinc-400">
            Duration: <span className="text-zinc-200 tabular-nums">{formatDuration(dag.totalDurationMs)}</span>
          </span>
          <span className="text-zinc-400">
            Cost: <span className="text-zinc-200 tabular-nums"><LegacyCost>{formatCost(dag.totalCostUsd)}</LegacyCost></span>
          </span>
          {totalInputTokens !== null && (
            <span className="text-zinc-400">
              Tokens:{" "}
              <span className="text-zinc-200 tabular-nums">
                {formatNumber(totalInputTokens)} in · {formatNumber(totalOutputTokens ?? 0)} out
                {totalCacheRead ? ` · ${formatNumber(totalCacheRead)} cache` : ""}
              </span>
            </span>
          )}
        </div>
      </RSection>

      {/* INTERLEAVED NARRATIVE — full-width, ask → outcome per step, hierarchical */}
      <RSection label="Narrative">
        <NarrativeList dag={dag} />
      </RSection>

      {/* SIDE-BY-SIDE: Skill reports (← Open in DAG) + Trace timeline (← Open waterfall) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <section
          aria-labelledby="story-skill-reports-heading"
          className="rounded-md border border-zinc-800 bg-zinc-950/30 p-4 space-y-3"
        >
          <header className="flex items-center justify-between gap-2">
            <h4
              id="story-skill-reports-heading"
              className="text-[10px] font-semibold text-zinc-300 uppercase tracking-[0.18em] flex items-center gap-1.5"
            >
              <span aria-hidden="true" className="text-emerald-400">⚙</span>
              Skill reports
            </h4>
            <span className="text-[10px] text-zinc-500">deep detail · pivot to DAG</span>
          </header>
          <SkillReportsList dag={dag} onOpenInDag={onOpenInDag} />
        </section>

        <section
          aria-labelledby="story-trace-timeline-heading"
          className="rounded-md border border-zinc-800 bg-zinc-950/30 p-4 space-y-3"
        >
          <header className="flex items-center justify-between gap-2">
            <h4
              id="story-trace-timeline-heading"
              className="text-[10px] font-semibold text-zinc-300 uppercase tracking-[0.18em] flex items-center gap-1.5"
            >
              <span aria-hidden="true" className="text-indigo-400">〰</span>
              Trace timeline
            </h4>
            <span className="text-[10px] text-zinc-500">narrative · pivot to waterfall</span>
          </header>
          <TraceTimelineList dag={dag} ownerFilter={ownerFilter} />
        </section>
      </div>
    </div>
  );
}
