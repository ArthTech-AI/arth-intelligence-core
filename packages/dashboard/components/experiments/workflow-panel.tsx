"use client";

// ─── WorkflowPanel — T14 ─────────────────────────────────────────────────────
// Workflow attribution panel for the /experiments compare view.
// US-5 AC: renders slash-commands / tool-calls / agent time breakdown.
// EC-8: renders "Observer-hook data unavailable" banner per side when missing.

interface WorkflowSide {
  /** slash-command breakdown keyed by skill_name (toolkit:pr, claude-builtin:pr, freeform) */
  slashCommands: Record<string, number> | null;
  /** tool call breakdown keyed by tool name */
  toolCalls: Record<string, number> | null;
  /** time breakdown in ms keyed by agent name */
  agentTime: Record<string, number> | null;
}

export interface WorkflowBlock {
  left: WorkflowSide | null;
  right: WorkflowSide | null;
}

interface WorkflowPanelProps {
  leftLabel: string;
  rightLabel: string;
  workflow: WorkflowBlock;
}

// ─── Per-side panel ───────────────────────────────────────────────────────────

function SidePanel({
  label,
  side,
}: {
  label: string;
  side: WorkflowSide | null;
}) {
  // EC-8: missing observer-hook data — render instructional banner
  if (
    side === null ||
    (side.slashCommands === null && side.toolCalls === null && side.agentTime === null)
  ) {
    return (
      <div
        className="flex items-start gap-2 px-3 py-3 bg-zinc-800/30 border border-zinc-800 rounded-sm text-xs text-zinc-500"
        data-testid={`workflow-unavailable-${label}`}
        role="note"
      >
        <span className="flex-shrink-0 mt-0.5" aria-hidden="true">○</span>
        <span>
          Observer-hook data unavailable for{" "}
          <span className="font-mono text-zinc-400">{label}</span> — install claude-agents hook to enable attribution.
        </span>
      </div>
    );
  }

  const hasSlashCmds = side.slashCommands && Object.keys(side.slashCommands).length > 0;
  const hasToolCalls = side.toolCalls && Object.keys(side.toolCalls).length > 0;
  const hasAgentTime = side.agentTime && Object.keys(side.agentTime).length > 0;

  function fmtDuration(ms: number): string {
    if (ms < 1_000) return `${ms}ms`;
    if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
    return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;
  }

  function skillColor(name: string): string {
    if (name.startsWith("toolkit:")) return "text-indigo-400";
    if (name.startsWith("claude-builtin:")) return "text-amber-400";
    return "text-zinc-400";
  }

  return (
    <div className="space-y-3" data-testid={`workflow-side-${label}`}>
      {/* Slash commands */}
      {hasSlashCmds && (
        <div>
          <p className="text-[9px] text-zinc-600 uppercase tracking-widest mb-1.5">
            Slash commands
          </p>
          <div className="space-y-1">
            {Object.entries(side.slashCommands!).sort((a, b) => b[1] - a[1]).map(([name, count]) => (
              <div key={name} className="flex items-center justify-between gap-2">
                <span className={`text-xs font-mono truncate ${skillColor(name)}`}>
                  {name}
                </span>
                <span className="text-xs text-zinc-500 tabular-nums flex-shrink-0">
                  ×{count}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tool calls */}
      {hasToolCalls && (
        <div>
          <p className="text-[9px] text-zinc-600 uppercase tracking-widest mb-1.5">
            Tool calls
          </p>
          <div className="space-y-1">
            {Object.entries(side.toolCalls!).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => (
              <div key={name} className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400 truncate">{name}</span>
                <span className="text-xs text-zinc-500 tabular-nums flex-shrink-0">
                  ×{count}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Agent time */}
      {hasAgentTime && (
        <div>
          <p className="text-[9px] text-zinc-600 uppercase tracking-widest mb-1.5">
            Agent time
          </p>
          <div className="space-y-1">
            {Object.entries(side.agentTime!).sort((a, b) => b[1] - a[1]).map(([name, ms]) => (
              <div key={name} className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400 truncate">{name}</span>
                <span className="text-xs text-zinc-500 tabular-nums flex-shrink-0">
                  {fmtDuration(ms)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Available but empty */}
      {!hasSlashCmds && !hasToolCalls && !hasAgentTime && (
        <p className="text-xs text-zinc-600 italic">No attribution data recorded.</p>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function WorkflowPanel({ leftLabel, rightLabel, workflow }: WorkflowPanelProps) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden" data-testid="workflow-panel">
      {/* Header */}
      <div className="px-4 py-3 border-b border-zinc-800 flex items-center gap-2">
        <span className="text-[9px] text-zinc-500 uppercase tracking-widest">
          Workflow Attribution
        </span>
        <span className="text-[10px] text-zinc-600">
          (slash commands · tool calls · agent time)
        </span>
      </div>

      {/* Two-column layout */}
      <div className="grid grid-cols-2 divide-x divide-zinc-800">
        <div className="p-4">
          <p className="text-[10px] font-mono text-zinc-400 mb-3 truncate">{leftLabel}</p>
          <SidePanel label={leftLabel} side={workflow.left} />
        </div>
        <div className="p-4">
          <p className="text-[10px] font-mono text-zinc-400 mb-3 truncate">{rightLabel}</p>
          <SidePanel label={rightLabel} side={workflow.right} />
        </div>
      </div>
    </div>
  );
}
