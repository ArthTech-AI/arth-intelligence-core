"use client";

import { useEffect, useState } from "react";
import type { AgentNode, NodeKind, SessionInsight } from "@/lib/queries-agent-dag";
import { NodeReport } from "./node-report";
import { UnitNarrative } from "./unit-narrative";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AgentDetailPaneProps {
  node: AgentNode | null;
  onClose: () => void;
  insights?: SessionInsight[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms === 0) return "instant";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatCost(usd: number | null): string {
  if (usd === null) return "—";
  return _formatCost(usd);
}

function formatNumber(n: number): string {
  return n.toLocaleString();
}

const KIND_BADGE: Record<NodeKind, { icon: string; classes: string; label: string; description: string }> = {
  "toolkit-skill": {
    icon: "⚙",
    classes: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20",
    label: "Toolkit Skill",
    description: "An Arth toolkit slash command",
  },
  "claude-skill": {
    icon: "⚡",
    classes: "text-sky-400 bg-sky-500/10 border-sky-500/20",
    label: "Claude Skill",
    description: "A built-in Claude Code skill",
  },
  "third-party": {
    icon: "◆",
    classes: "text-amber-300 bg-amber-500/10 border-amber-500/25",
    label: "3rd Party",
    description: "A skill from an installed third-party marketplace plugin",
  },
  "agent": {
    icon: "◈",
    classes: "text-violet-400 bg-violet-500/10 border-violet-500/20",
    label: "Agent",
    description: "A Task-dispatched subagent",
  },
  "naked": {
    icon: "◌",
    classes: "text-zinc-400 bg-zinc-800 border-zinc-700",
    label: "Conversation",
    description: "Direct prompting — no skill or subagent",
  },
};

const STATUS_STYLES: Record<AgentNode["status"], string> = {
  done:    "bg-emerald-500/10 border-emerald-500/20 text-emerald-400",
  active:  "bg-blue-500/10 border-blue-500/20 text-blue-400",
  pending: "bg-zinc-800 border-zinc-700 text-zinc-400",
  error:   "bg-red-500/10 border-red-500/20 text-red-400",
};

// ─── Sub-components ───────────────────────────────────────────────────────────

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 pb-5 border-b border-zinc-900 last:border-b-0 last:pb-0">
      <h3 className="text-[10px] font-semibold text-zinc-400 uppercase tracking-[0.18em]">{label}</h3>
      {children}
    </section>
  );
}

function FilesList({ files }: { files: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? files : files.slice(0, 8);
  return (
    <div className="space-y-0.5">
      {visible.map((f) => (
        <div key={f} className="font-mono text-[11px] text-zinc-400 truncate">{f}</div>
      ))}
      {files.length > 8 && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="text-[11px] text-zinc-400 hover:text-zinc-300 transition-colors mt-1"
        >
          {expanded ? "Show less" : `+${files.length - 8} more`}
        </button>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function AgentDetailPane({ node, onClose, insights = [] }: AgentDetailPaneProps) {
  // ESC to close
  useEffect(() => {
    if (!node) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [node, onClose]);

  if (!node) return null;

  const kindBadge = KIND_BADGE[node.kind];
  const hasTokens =
    node.inputTokens !== null ||
    node.outputTokens !== null ||
    node.cacheReadTokens !== null ||
    node.cacheWriteTokens !== null;

  return (
    <aside
      aria-label={`Detail for ${node.label}`}
      aria-live="polite"
      data-testid="agent-detail-drawer"
      className="relative w-full h-full flex flex-col rounded-md border border-zinc-800 bg-zinc-950 overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-zinc-800 flex-shrink-0">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 mb-2 flex-wrap">
            <span
              title={kindBadge.description}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium ${kindBadge.classes}`}
            >
              <span aria-hidden="true">{kindBadge.icon}</span>
              {kindBadge.label}
            </span>
            <span className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-medium uppercase tracking-wide ${STATUS_STYLES[node.status]}`}>
              {node.status}
            </span>
            {node.toolErrorCount > 0 && (
              <span
                title={`${node.toolErrorCount} tool failure${node.toolErrorCount === 1 ? "" : "s"} during execution`}
                className="text-[10px] text-amber-400 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded"
              >
                ⚠ {node.toolErrorCount}
              </span>
            )}
          </div>
          <h2 className="text-sm font-semibold text-zinc-100 leading-tight truncate">
            {node.label}
          </h2>
          <div className="flex items-center gap-2 mt-1.5 flex-wrap text-[11px] text-zinc-400">
            <span className="font-mono">{node.slug}</span>
            {node.model && (
              <>
                <span aria-hidden="true">·</span>
                <span>{node.model}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{formatDuration(node.durationMs)}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums"><LegacyCost>{formatCost(node.costUsd)}</LegacyCost></span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{node.spanCount} span{node.spanCount === 1 ? "" : "s"}</span>
            {node.traceId && (
              <>
                <span aria-hidden="true">·</span>
                <a
                  href={`/traces/${node.traceId}`}
                  className="text-indigo-400 hover:text-indigo-300 transition-colors"
                  data-testid="view-trace-waterfall"
                >
                  ↗ trace waterfall
                </a>
              </>
            )}
          </div>
        </div>
        <button
          onClick={onClose}
          className="flex-shrink-0 text-zinc-400 hover:text-zinc-200 transition-colors p-1.5 rounded hover:bg-zinc-900"
          aria-label="Close detail pane"
        >
          ✕
        </button>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">

        {/* The shared story format — identical here and in the Story skill reports. */}
        <UnitNarrative node={node} />

        {/* RAW DETAIL — collapsed at the bottom; the narrative above is the default view */}
        <details className="group/raw pt-1 border-t border-zinc-900">
          <summary className="cursor-pointer list-none flex items-center gap-2 text-[10px] font-semibold text-zinc-500 uppercase tracking-[0.18em] hover:text-zinc-300 transition-colors py-2">
            <span className="text-zinc-600 group-open/raw:rotate-90 transition-transform inline-block" aria-hidden="true">▶</span>
            Raw detail · report · tools · files · tokens
          </summary>
          <div className="pt-3 space-y-5">

        <Section label="Report">
          <NodeReport
            node={node}
            nodeInsights={insights.filter(
              (ins) =>
                ins.description.toLowerCase().includes(node.id.toLowerCase()) ||
                ins.description.toLowerCase().includes(node.label.toLowerCase()) ||
                ins.title.toLowerCase().includes(node.label.toLowerCase()),
            )}
          />
        </Section>

        {node.toolBreakdown.length > 0 && (
          <Section label="Tool breakdown">
            <div className="space-y-1">
              {node.toolBreakdown.map((t) => (
                <div key={t.tool} className="flex items-baseline justify-between gap-3 text-[11px]">
                  <span className="text-zinc-300 font-mono truncate">{t.tool}</span>
                  <span className="flex items-baseline gap-3 text-zinc-400 tabular-nums flex-shrink-0">
                    <span>{t.count}×</span>
                    <span className="text-zinc-600">{formatDuration(t.durationMs)}</span>
                  </span>
                </div>
              ))}
            </div>
          </Section>
        )}

        {node.filesTouched.length > 0 && (
          <Section label={`Files touched (${node.filesTouched.length})`}>
            <FilesList files={node.filesTouched} />
          </Section>
        )}

        {hasTokens && (
          <Section label="Tokens">
            <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-[11px]">
              {node.inputTokens !== null && (
                <div className="flex justify-between">
                  <span className="text-zinc-400">Input</span>
                  <span className="text-zinc-300 tabular-nums">{formatNumber(node.inputTokens)}</span>
                </div>
              )}
              {node.outputTokens !== null && (
                <div className="flex justify-between">
                  <span className="text-zinc-400">Output</span>
                  <span className="text-zinc-300 tabular-nums">{formatNumber(node.outputTokens)}</span>
                </div>
              )}
              {node.cacheReadTokens !== null && (
                <div className="flex justify-between">
                  <span className="text-zinc-400">Cache read</span>
                  <span className="text-zinc-300 tabular-nums">{formatNumber(node.cacheReadTokens)}</span>
                </div>
              )}
              {node.cacheWriteTokens !== null && (
                <div className="flex justify-between">
                  <span className="text-zinc-400">Cache write</span>
                  <span className="text-zinc-300 tabular-nums">{formatNumber(node.cacheWriteTokens)}</span>
                </div>
              )}
            </div>
          </Section>
        )}

          </div>
        </details>

      </div>
    </aside>
  );
}
