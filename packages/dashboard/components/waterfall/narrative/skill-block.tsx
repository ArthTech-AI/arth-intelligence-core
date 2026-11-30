"use client";

/**
 * SkillBlock — collapsible block for a single SkillGroup.
 * Lazily mounts <SpanWaterfall> only when expanded (saves render cost on long sessions).
 * Threads traceStartNs + traceDurationMs from parent so bar widths are
 * computed against the full-trace timeline, not just the subset.
 */

import { useState } from "react";
import type { SkillGroup } from "@/lib/narrative/group-by-skill";
import { formatDuration } from "@/lib/narrative/format-duration";
import { SpanWaterfall } from "@/components/waterfall/span-waterfall";

interface SkillBlockProps {
  group: SkillGroup;
  defaultCollapsed: boolean;
  /** Full-trace timeline origin — passed through to SpanWaterfall */
  traceStartNs: bigint;
  /** Full-trace duration — passed through to SpanWaterfall */
  traceDurationMs: number;
  index: number;
}

export function SkillBlock({
  group,
  defaultCollapsed,
  traceStartNs,
  traceDurationMs,
  index,
}: SkillBlockProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  // Track whether <SpanWaterfall> has ever been mounted so we keep it alive after first expand
  const [hasExpanded, setHasExpanded] = useState(!defaultCollapsed);

  const label = group.skillName ?? "Unstructured";
  const dur = formatDuration(group.durationMs);

  function handleToggle() {
    setCollapsed((v) => {
      const next = !v;
      if (!next) setHasExpanded(true); // mark expanded at least once
      return next;
    });
  }

  return (
    <div
      className="border border-zinc-800 rounded-sm overflow-hidden"
      data-testid={`skill-block-${index}`}
    >
      {/* Header */}
      <button
        type="button"
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-zinc-800/40 transition-colors duration-100 focus:outline-none focus:ring-1 focus:ring-indigo-500/20 text-left"
        onClick={handleToggle}
        aria-expanded={!collapsed}
        aria-controls={`skill-block-body-${index}`}
        aria-label={`${label} skill block — ${group.spans.length} spans`}
      >
        {/* Chevron */}
        <span className="text-zinc-500 text-xs w-3 flex-shrink-0">
          {collapsed ? "›" : "⌄"}
        </span>

        {/* Skill name */}
        <span className="text-xs font-medium text-indigo-300 flex-1 min-w-0 truncate">
          {label}
        </span>

        {/* Stats row */}
        <div className="flex items-center gap-3 flex-shrink-0">
          {dur !== "—" && (
            <span className="num text-[10px] text-zinc-500" title="Duration">
              {dur}
            </span>
          )}
          {group.agentNames.size > 0 && (
            <span
              className="text-[10px] text-zinc-500"
              title={`Agents: ${[...group.agentNames].join(", ")}`}
            >
              {group.agentNames.size} agent{group.agentNames.size !== 1 ? "s" : ""}
            </span>
          )}
          {group.toolCallCount > 0 && (
            <span className="text-[10px] text-zinc-500" title="Tool calls">
              {group.toolCallCount} tool{group.toolCallCount !== 1 ? "s" : ""}
            </span>
          )}
          {group.failureCount > 0 && (
            <span
              className="text-[10px] text-rose-400 font-medium"
              title="Failures (tool errors + permission denials)"
            >
              {group.failureCount} fail{group.failureCount !== 1 ? "s" : ""}
            </span>
          )}
          <span className="num text-[10px] text-zinc-600">
            {group.spans.length} span{group.spans.length !== 1 ? "s" : ""}
          </span>
        </div>
      </button>

      {/* Body — lazy mount on first expand */}
      <div
        id={`skill-block-body-${index}`}
        className={collapsed ? "hidden" : "block"}
      >
        {hasExpanded && (
          <div className="border-t border-zinc-800">
            <SpanWaterfall
              spans={group.spans}
              traceDurationMs={traceDurationMs}
              traceStartNs={traceStartNs}
            />
          </div>
        )}
      </div>
    </div>
  );
}
