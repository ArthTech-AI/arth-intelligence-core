/**
 * story-item.tsx — Single story item renderer for the live story stream.
 *
 * Discriminated by StoryItem.kind:
 *   text        — plain prose paragraph (zinc-300, no border)
 *   tool_group  — collapsed read-burst, click to expand
 *   tool        — bordered card, icon by tool, result preview, spinner
 *   agent_spawned — full-width section header with child nesting
 *   question    — reuses AskUserCard
 *   phase_report — end-of-phase summary card with stat grid
 *
 * Design tokens: TOOL_ICON, STORY_ITEM_STATUS_COLOR from run-tokens.ts.
 * WCAG AA: all status colors verified in run-tokens.ts header notes.
 */

"use client";

import { useState } from "react";
import { AskUserCard } from "./ask-user-card";
import { TOOL_ICON, STORY_ITEM_STATUS_COLOR, type StoryItemStatus } from "./run-tokens";
import type { PhaseReport } from "@arth/engine";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ToolResult {
  ok: boolean;
  resultPreview: string | null;
}

export interface ToolEntry {
  toolUseId: string;
  toolName: string;
  inputSummary: string;
  result?: ToolResult;
  status: StoryItemStatus;
}

export type StoryItem =
  | { kind: "text"; id: string; ts: Date; text: string }
  | { kind: "tool_group"; id: string; ts: Date; groupKey: string; tools: ToolEntry[] }
  | { kind: "tool"; id: string; ts: Date; toolName: string; inputSummary: string; result?: ToolResult; status: StoryItemStatus }
  | { kind: "agent_spawned"; id: string; ts: Date; subagentType: string; taskDescription: string; toolUseId: string; childItems?: StoryItem[] }
  | { kind: "question"; id: string; ts: Date; questionId: string; question: string; choices: Array<{ value: string; label?: string }> | null; answered?: boolean; answeredValue?: string | null; runId: string }
  | { kind: "phase_report"; id: string; ts: Date; phaseLabel: string; durationSecs: number; report: PhaseReport };

// ─── Helpers ──────────────────────────────────────────────────────────────────

function toolIcon(toolName: string): string {
  return TOOL_ICON[toolName] ?? TOOL_ICON["default"]!;
}

function formatDuration(secs: number): string {
  if (secs < 60) return `${secs.toFixed(0)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}m ${s}s`;
}

function TimeStamp({ ts }: { ts: Date }) {
  const t = ts.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return <span className="text-zinc-600 font-mono text-xs ml-auto flex-shrink-0">{t}</span>;
}

// ─── Text item ────────────────────────────────────────────────────────────────

function TextItem({ item }: { item: Extract<StoryItem, { kind: "text" }> }) {
  return (
    <p
      className="text-sm text-zinc-300 leading-relaxed px-1"
      data-testid="story-item-text"
    >
      {item.text}
    </p>
  );
}

// ─── Tool group (read-burst) ──────────────────────────────────────────────────

function ToolGroupItem({ item }: { item: Extract<StoryItem, { kind: "tool_group" }> }) {
  const [expanded, setExpanded] = useState(false);
  const count = item.tools.length;
  const preview = item.tools
    .slice(0, 3)
    .map((t) => t.inputSummary)
    .join(", ");
  const suffix = count > 3 ? `, …` : "";

  return (
    <div className="rounded-sm border border-zinc-800 bg-zinc-900/40" data-testid="story-item-tool_group">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800/40 transition-colors focus-visible:outline focus-visible:outline-indigo-500 rounded-sm"
        aria-expanded={expanded}
        aria-label={`Read burst: ${count} files`}
      >
        <span aria-hidden="true">{toolIcon("Read")}</span>
        <span className="text-xs text-zinc-400 flex-1 truncate">
          Read {count} {count === 1 ? "file" : "files"}{" "}
          <span className="text-zinc-600">({preview}{suffix})</span>
        </span>
        <span
          className={`text-zinc-500 text-xs transition-transform ${expanded ? "rotate-90" : ""}`}
          aria-hidden="true"
        >
          ›
        </span>
        <TimeStamp ts={item.ts} />
      </button>

      {expanded && (
        <ul className="px-3 pb-2 space-y-0.5" data-testid="tool-group-expanded">
          {item.tools.map((t) => (
            <li key={t.toolUseId} className="text-xs text-zinc-500 font-mono truncate">
              {t.inputSummary}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ─── Single tool card ─────────────────────────────────────────────────────────

function ToolItem({ item }: { item: Extract<StoryItem, { kind: "tool" }> }) {
  const [expanded, setExpanded] = useState(false);
  const statusColor = STORY_ITEM_STATUS_COLOR[item.status];
  const icon = toolIcon(item.toolName);
  const isBash = item.toolName === "Bash";
  const firstLine = item.inputSummary.split("\n")[0] ?? item.inputSummary;
  const hasResult = item.result !== undefined;
  const hasPreview = hasResult && item.result!.resultPreview;
  const isError = hasResult && !item.result!.ok;

  return (
    <div
      className={`rounded-sm border bg-zinc-900/40 overflow-hidden ${
        isError ? "border-red-800" : "border-zinc-800"
      }`}
      data-testid="story-item-tool"
      data-tool-name={item.toolName}
      data-status={item.status}
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <span aria-hidden="true" className="flex-shrink-0">{icon}</span>
        <span className="text-xs text-zinc-300 flex-1 truncate">
          <span className="text-zinc-500">{item.toolName}:</span>{" "}
          {isBash ? (
            <code className="bg-zinc-800 px-1 py-0.5 rounded text-zinc-300 font-mono text-xs">
              {firstLine}
            </code>
          ) : (
            <span>{item.inputSummary}</span>
          )}
        </span>

        {/* Status indicator */}
        {item.status === "running" && (
          <span
            className="h-1.5 w-1.5 rounded-full bg-indigo-400 animate-pulse flex-shrink-0"
            aria-label="Running"
          />
        )}
        {item.status === "done" && (
          <span className={`text-xs font-mono ${statusColor} flex-shrink-0`}>✓</span>
        )}
        {item.status === "error" && (
          <span className={`text-xs font-mono ${statusColor} flex-shrink-0`}>✗</span>
        )}

        {/* Expand button when there's a result */}
        {hasPreview && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-zinc-600 hover:text-zinc-400 text-xs ml-1 flex-shrink-0 focus-visible:outline focus-visible:outline-indigo-500"
            aria-expanded={expanded}
            aria-label="Toggle result preview"
          >
            {expanded ? "▲" : "▼"}
          </button>
        )}

        <TimeStamp ts={item.ts} />
      </div>

      {/* Error preview (always shown, not behind expand) */}
      {isError && item.result!.resultPreview && !expanded && (
        <div className="px-3 pb-2">
          <p className="text-xs text-red-400 font-mono truncate">{item.result!.resultPreview}</p>
        </div>
      )}

      {/* Expanded result preview */}
      {expanded && hasPreview && (
        <div className="border-t border-zinc-800 px-3 py-2" data-testid="tool-result-preview">
          <pre
            className={`text-xs font-mono whitespace-pre-wrap break-words ${
              isError ? "text-red-400" : "text-zinc-500"
            }`}
          >
            {item.result!.resultPreview}
          </pre>
        </div>
      )}
    </div>
  );
}

// ─── Agent spawned ────────────────────────────────────────────────────────────

function AgentSpawnedItem({ item }: { item: Extract<StoryItem, { kind: "agent_spawned" }> }) {
  const [collapsed, setCollapsed] = useState(false);
  const hasChildren = item.childItems && item.childItems.length > 0;

  return (
    <div
      className="rounded-sm border border-indigo-800/50 bg-indigo-500/5 overflow-hidden"
      data-testid="story-item-agent_spawned"
    >
      <button
        type="button"
        onClick={() => hasChildren && setCollapsed((v) => !v)}
        className={`w-full flex items-center gap-2 px-3 py-2 text-left ${
          hasChildren ? "hover:bg-indigo-500/5 cursor-pointer" : "cursor-default"
        } transition-colors focus-visible:outline focus-visible:outline-indigo-500`}
        aria-expanded={hasChildren ? !collapsed : undefined}
        disabled={!hasChildren}
      >
        <span aria-hidden="true" className="flex-shrink-0">{toolIcon("Task")}</span>
        <div className="flex-1 min-w-0">
          <span className="text-xs font-medium text-indigo-300 mr-2">
            {item.subagentType} agent
          </span>
          <span className="text-xs text-zinc-400 truncate">{item.taskDescription}</span>
        </div>
        {hasChildren && (
          <span
            className={`text-zinc-500 text-xs transition-transform flex-shrink-0 ${collapsed ? "" : "rotate-90"}`}
            aria-hidden="true"
          >
            ›
          </span>
        )}
        <TimeStamp ts={item.ts} />
      </button>

      {/* Child items with left border nesting */}
      {hasChildren && !collapsed && (
        <ul
          className="border-l-2 border-indigo-800/40 ml-4 mr-2 mb-2 space-y-1 pl-3"
          data-testid="agent-children"
        >
          {item.childItems!.map((child) => (
            <li key={child.id}>
              <StoryItemRenderer item={child} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ─── Question item ────────────────────────────────────────────────────────────

function QuestionItem({ item }: { item: Extract<StoryItem, { kind: "question" }> }) {
  if (item.answered) {
    return (
      <div
        className="flex items-start gap-2 px-3 py-2 border border-zinc-800 rounded-sm bg-zinc-900/40"
        data-testid="story-item-question-answered"
      >
        <span className="text-emerald-400 text-xs flex-shrink-0 mt-0.5">✓</span>
        <div className="flex-1 min-w-0 space-y-0.5">
          <p className="text-xs text-zinc-500">{item.question}</p>
          <p className="text-sm text-zinc-300">{item.answeredValue}</p>
        </div>
        <TimeStamp ts={item.ts} />
      </div>
    );
  }

  return (
    <div data-testid="story-item-question">
      <AskUserCard
        runId={item.runId}
        questionId={item.questionId}
        question={item.question}
        choices={item.choices}
      />
    </div>
  );
}

// ─── Phase report ─────────────────────────────────────────────────────────────

function PhaseReportItem({ item }: { item: Extract<StoryItem, { kind: "phase_report" }> }) {
  const [filesExpanded, setFilesExpanded] = useState(false);
  const { report } = item;
  const hasFiles = report.filesWritten.length > 0;

  return (
    <div
      className="rounded-sm border border-emerald-800/50 bg-emerald-950/10 overflow-hidden"
      data-testid="story-item-phase_report"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-emerald-800/30">
        <span className="h-2 w-2 rounded-full bg-emerald-400 flex-shrink-0" aria-hidden="true" />
        <span className="text-xs font-medium text-emerald-300 flex-1">
          Phase: {item.phaseLabel} — done in {formatDuration(item.durationSecs)}
        </span>
        <TimeStamp ts={item.ts} />
      </div>

      {/* Stat grid */}
      <div className="px-3 py-2 grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-4">
        {/* Files written */}
        <div className="space-y-0.5">
          <p className="text-xs text-zinc-500 uppercase tracking-wide">Files Written</p>
          <div className="flex items-center gap-1">
            <p className="text-sm text-zinc-200">{report.filesWritten.length}</p>
            {hasFiles && (
              <button
                type="button"
                onClick={() => setFilesExpanded((v) => !v)}
                className="text-xs text-zinc-600 hover:text-zinc-400 focus-visible:outline focus-visible:outline-indigo-500"
                aria-expanded={filesExpanded}
                aria-label="Toggle files list"
              >
                {filesExpanded ? "▲" : "▼"}
              </button>
            )}
          </div>
        </div>

        {/* Files read */}
        <div className="space-y-0.5">
          <p className="text-xs text-zinc-500 uppercase tracking-wide">Files Read</p>
          <p className="text-sm text-zinc-200">{report.filesRead}</p>
        </div>

        {/* Bash count */}
        <div className="space-y-0.5">
          <p className="text-xs text-zinc-500 uppercase tracking-wide">Bash</p>
          <p className="text-sm text-zinc-200">{report.bashCommands}</p>
        </div>

        {/* Agents */}
        <div className="space-y-0.5">
          <p className="text-xs text-zinc-500 uppercase tracking-wide">Agents</p>
          <p className="text-sm text-zinc-200">{report.agentsSpawned.length}</p>
        </div>
      </div>

      {/* Files written list (expandable) */}
      {filesExpanded && hasFiles && (
        <ul
          className="px-3 pb-2 space-y-0.5 border-t border-zinc-800/50"
          data-testid="phase-report-files"
        >
          {report.filesWritten.map((f) => (
            <li key={f} className="text-xs text-zinc-500 font-mono truncate">
              {f}
            </li>
          ))}
        </ul>
      )}

      {/* Phase-specific extras */}
      {report.planSummary && (
        <div className="px-3 pb-2 border-t border-zinc-800/50" data-testid="phase-report-plan-summary">
          <p className="text-xs text-zinc-500 uppercase tracking-wide mb-1 mt-2">Plan Summary</p>
          {/* Render as markdown-light — preserve line breaks */}
          <p className="text-sm text-zinc-300 whitespace-pre-line">{report.planSummary}</p>
        </div>
      )}

      {(report.testsRun !== null || report.testsFailed !== null) && (
        <div className="px-3 pb-2 border-t border-zinc-800/50">
          <p className="text-xs text-zinc-500 uppercase tracking-wide mb-1 mt-2">Tests</p>
          <p
            className={`text-sm ${
              report.testsFailed && report.testsFailed > 0 ? "text-red-300" : "text-emerald-300"
            }`}
            data-testid="phase-report-tests"
          >
            {report.testsRun ?? 0} run
            {report.testsFailed ? `, ${report.testsFailed} failed` : ", 0 failed"}
          </p>
        </div>
      )}

      {report.prUrl && (
        <div className="px-3 pb-2 border-t border-zinc-800/50">
          <p className="text-xs text-zinc-500 uppercase tracking-wide mb-1 mt-2">Pull Request</p>
          <a
            href={report.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-indigo-400 hover:text-indigo-300 underline truncate block"
            data-testid="phase-report-pr-url"
          >
            {report.prUrl}
          </a>
        </div>
      )}

      {(report.commitCount !== null || report.branch !== null) && (
        <div className="px-3 pb-2 border-t border-zinc-800/50">
          <p className="text-xs text-zinc-500 uppercase tracking-wide mb-1 mt-2">Ship</p>
          <p className="text-sm text-zinc-300">
            {report.commitCount !== null && `${report.commitCount} commit${report.commitCount !== 1 ? "s" : ""}`}
            {report.branch && (
              <span className="ml-2 font-mono text-xs text-zinc-500">{report.branch}</span>
            )}
          </p>
        </div>
      )}

      {/* Agent names (if any) */}
      {report.agentsSpawned.length > 0 && (
        <div className="px-3 pb-2 border-t border-zinc-800/50">
          <p className="text-xs text-zinc-500 uppercase tracking-wide mb-1 mt-2">Agents Spawned</p>
          <ul className="space-y-0.5" data-testid="phase-report-agents">
            {report.agentsSpawned.map((a, i) => (
              <li key={i} className="text-xs text-zinc-400">
                <span className="text-indigo-300">{a.subagentType}</span>
                {a.description && <span className="text-zinc-600"> — {a.description}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ─── Main discriminated renderer ──────────────────────────────────────────────

export function StoryItemRenderer({ item }: { item: StoryItem }) {
  switch (item.kind) {
    case "text":
      return <TextItem item={item} />;
    case "tool_group":
      return <ToolGroupItem item={item} />;
    case "tool":
      return <ToolItem item={item} />;
    case "agent_spawned":
      return <AgentSpawnedItem item={item} />;
    case "question":
      return <QuestionItem item={item} />;
    case "phase_report":
      return <PhaseReportItem item={item} />;
    default: {
      // Exhaustive check — cast to never to ensure all cases are handled
      void (item as never);
      return <p className="text-xs text-zinc-600 italic px-1">Unknown item type</p>;
    }
  }
}
