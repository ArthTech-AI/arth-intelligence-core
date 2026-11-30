/**
 * story-stream.tsx — Per-phase live story view (terminal-style, smart aggregation).
 *
 * Replaces narration-stream.tsx's narrator-beat list with:
 *   - Phase sections (collapsible accordion, current phase always expanded)
 *   - Per-phase story items: prose text, tool cards, read-bursts, agent headers
 *   - Phase report cards at phase end
 *   - Fallback dim italic lines for system/error/inject_ack narration events
 *
 * DS-3: auto-scrolls to bottom on new events in the active phase.
 * DS-9: resync_marker events remain a banner in narration-stream (not rendered here).
 *
 * #91: aggregation pipeline (aggregate() fn):
 *   Pass 1 — pair tool_use + tool_result by toolUseId
 *   Pass 2 — group consecutive read-burst tool_use events with same groupKey
 *   Pass 3 — nest tool_use events under agent_spawned where toolUseId matches
 *   Pass 4 — convert run.phase.report → phase_report StoryItem
 *   Pass 5 — convert question events → question StoryItems
 */

"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { StoryItemRenderer } from "./story-item";
import { NarrationCard } from "./narration-card";
import { PHASE_STATUS_COLOR, PHASE_DISPLAY_LABEL, type RunStatus, type RunPhaseStatus, type NarrationKind } from "./run-tokens";
import type { StoryItem, ToolEntry, ToolResult } from "./story-item";
import type { RunEvent } from "@arth/engine";
import type { RunDetailPhase } from "./run-detail";

// ─── Props ────────────────────────────────────────────────────────────────────

export interface StoryStreamProps {
  phases: RunDetailPhase[];
  /** Chronological events received via SSE (all types). */
  events: RunEvent[];
  currentPhaseId: string | null | undefined;
  runStatus: RunStatus;
  /** runId needed for AskUserCard question items. */
  runId: string;
  /** When true, auto-scrolls to bottom on new events in the active phase. */
  autoScroll?: boolean;
}

// ─── Aggregation helpers ──────────────────────────────────────────────────────

type RawEvent = RunEvent;

/**
 * Aggregate raw RunEvent[] into StoryItem[] for a given phaseId.
 *
 * Passes:
 *   1. Pair tool_use + tool_result by toolUseId
 *   2. Group consecutive read-burst tool_use events with same groupKey
 *   3. Nest tool_use/text events under agent_spawned (best-effort by position)
 *   4. Convert run.phase.report → phase_report item
 *   5. Convert question events → question items
 *
 * Correctness:
 *   - Stable sort by event.seq (monotonic per run)
 *   - Deduplication via toolUseId / questionId sets
 *   - Optimistic: tool_use without result → status="running"
 */
export function aggregate(events: RawEvent[], phaseId: string, runId: string): StoryItem[] {
  // Filter to this phase's events + sort by seq
  const phaseEvents = events
    .filter((e) => {
      const eid = (e as unknown as Record<string, unknown>)["phaseId"];
      return eid === phaseId;
    })
    .sort((a, b) => a.seq - b.seq);

  // Pass 1: build toolUseId → result map
  const resultMap = new Map<string, ToolResult>();
  for (const e of phaseEvents) {
    if (e.type === "run.assistant.tool_result") {
      if (!resultMap.has(e.toolUseId)) {
        resultMap.set(e.toolUseId, {
          ok: e.ok,
          resultPreview: e.resultPreview,
        });
      }
    }
  }

  // Pass 1b: build toolUseId → agent_spawned map
  const agentSpawnMap = new Map<string, RawEvent & { type: "run.agent.spawned" }>();
  for (const e of phaseEvents) {
    if (e.type === "run.agent.spawned") {
      agentSpawnMap.set(e.toolUseId, e);
    }
  }

  // Pass 5: build question maps
  const questionMap = new Map<string, {
    questionId: string;
    question: string;
    choices: string[] | null;
    answeredValue?: string | null;
    answered: boolean;
    seq: number;
  }>();
  for (const e of phaseEvents) {
    if (e.type === "run.question.opened") {
      if (!questionMap.has(e.questionId)) {
        questionMap.set(e.questionId, {
          questionId: e.questionId,
          question: e.question,
          choices: e.choices,
          answered: false,
          seq: e.seq,
        });
      }
    }
    if (e.type === "run.question.answered") {
      const q = questionMap.get(e.questionId);
      if (q) {
        q.answered = true;
        q.answeredValue = e.answer;
      }
    }
  }

  // Pass 2/3: iterate in order, building intermediate items list
  // We track which toolUseIds we've already emitted to dedupe
  const emittedToolUseIds = new Set<string>();
  const emittedQuestionIds = new Set<string>();

  const items: StoryItem[] = [];

  // We iterate through the events in seq order, skipping tool_result and
  // question.answered (they're consumed by their paired events).
  // For read-bursts, we accumulate consecutive same-groupKey tool_uses.

  let i = 0;
  while (i < phaseEvents.length) {
    const e = phaseEvents[i]!;

    // ── text ──
    if (e.type === "run.assistant.text") {
      items.push({
        kind: "text",
        id: `text-${e.seq}`,
        ts: new Date(e.at),
        text: e.text,
      });
      i++;
      continue;
    }

    // ── agent_spawned — render as section header; subsequent tool_uses become children ──
    if (e.type === "run.agent.spawned") {
      if (emittedToolUseIds.has(e.toolUseId)) {
        i++;
        continue;
      }
      emittedToolUseIds.add(e.toolUseId);

      // Look ahead: collect subsequent tool_use/text events until the next
      // agent_spawned or text event at the same level (best-effort v1 nesting).
      const childEvents: StoryItem[] = [];
      let j = i + 1;
      while (j < phaseEvents.length) {
        const ce = phaseEvents[j]!;
        if (ce.type === "run.agent.spawned") break;
        if (ce.type === "run.assistant.text") break;
        if (ce.type === "run.phase.report") break;
        if (ce.type === "run.assistant.tool_use") {
          if (!emittedToolUseIds.has(ce.toolUseId)) {
            emittedToolUseIds.add(ce.toolUseId);
            const result = resultMap.get(ce.toolUseId);
            const status: StoryItem["kind"] extends "tool" ? StoryItem & { kind: "tool" } : never = undefined as never;
            void status;
            const toolStatus = result
              ? result.ok ? "done" as const : "error" as const
              : "running" as const;
            childEvents.push({
              kind: "tool",
              id: `tool-${ce.toolUseId}`,
              ts: new Date(ce.at),
              toolName: ce.toolName,
              inputSummary: ce.inputSummary,
              result,
              status: toolStatus,
            });
          }
        }
        j++;
      }

      items.push({
        kind: "agent_spawned",
        id: `agent-${e.toolUseId}`,
        ts: new Date(e.at),
        subagentType: e.subagentType,
        taskDescription: e.taskDescription,
        toolUseId: e.toolUseId,
        childItems: childEvents.length > 0 ? childEvents : undefined,
      });

      // Skip past the consumed child events
      i = j;
      continue;
    }

    // ── tool_use ──
    if (e.type === "run.assistant.tool_use") {
      if (emittedToolUseIds.has(e.toolUseId)) {
        i++;
        continue;
      }

      // Skip Task tools — they're rendered as agent_spawned (the paired event handles it)
      if (e.toolName === "Task") {
        // Mark as emitted so we don't double-render if agent_spawned comes later
        emittedToolUseIds.add(e.toolUseId);
        i++;
        continue;
      }

      // Read-burst grouping: collect consecutive tool_use events with same non-null groupKey
      if (e.groupKey !== null) {
        const gk = e.groupKey;
        const grouped: ToolEntry[] = [];
        let j = i;
        while (j < phaseEvents.length) {
          const ge = phaseEvents[j]!;
          if (ge.type !== "run.assistant.tool_use") break;
          if (ge.groupKey !== gk) break;
          if (emittedToolUseIds.has(ge.toolUseId)) {
            j++;
            continue;
          }
          emittedToolUseIds.add(ge.toolUseId);
          const result = resultMap.get(ge.toolUseId);
          const toolStatus = result
            ? result.ok ? "done" as const : "error" as const
            : "running" as const;
          grouped.push({
            toolUseId: ge.toolUseId,
            toolName: ge.toolName,
            inputSummary: ge.inputSummary,
            result,
            status: toolStatus,
          });
          j++;
        }

        if (grouped.length >= 2) {
          items.push({
            kind: "tool_group",
            id: `tg-${gk}-${e.seq}`,
            ts: new Date(e.at),
            groupKey: gk,
            tools: grouped,
          });
          i = j;
          continue;
        } else {
          // Only 1 in the "burst" — fall through to single tool render
          // Reset the emitted state for the single item (we'll re-add below)
          if (grouped.length === 1) {
            // Already marked as emitted above, emit as single tool
            const single = grouped[0]!;
            items.push({
              kind: "tool",
              id: `tool-${single.toolUseId}`,
              ts: new Date(e.at),
              toolName: single.toolName,
              inputSummary: single.inputSummary,
              result: single.result,
              status: single.status,
            });
            i = j;
            continue;
          }
        }
      }

      // Single tool card
      emittedToolUseIds.add(e.toolUseId);
      const result = resultMap.get(e.toolUseId);
      const toolStatus = result
        ? result.ok ? "done" as const : "error" as const
        : "running" as const;
      items.push({
        kind: "tool",
        id: `tool-${e.toolUseId}`,
        ts: new Date(e.at),
        toolName: e.toolName,
        inputSummary: e.inputSummary,
        result,
        status: toolStatus,
      });
      i++;
      continue;
    }

    // ── tool_result — consumed in Pass 1, skip here ──
    if (e.type === "run.assistant.tool_result") {
      i++;
      continue;
    }

    // ── phase report ──
    if (e.type === "run.phase.report") {
      const phaseLabel = PHASE_DISPLAY_LABEL[e.phase as keyof typeof PHASE_DISPLAY_LABEL] ?? e.phase;
      items.push({
        kind: "phase_report",
        id: `pr-${e.seq}`,
        ts: new Date(e.at),
        phaseLabel,
        durationSecs: e.report.durationSecs,
        report: e.report,
      });
      i++;
      continue;
    }

    // ── question.opened → question item ──
    if (e.type === "run.question.opened") {
      if (!emittedQuestionIds.has(e.questionId)) {
        emittedQuestionIds.add(e.questionId);
        const qState = questionMap.get(e.questionId);
        const choices = (e.choices ?? null) as Array<{ value: string; label?: string }> | null;
        items.push({
          kind: "question",
          id: `q-${e.questionId}`,
          ts: new Date(e.at),
          questionId: e.questionId,
          question: e.question,
          choices,
          answered: qState?.answered ?? false,
          answeredValue: qState?.answeredValue ?? null,
          runId,
        });
      }
      i++;
      continue;
    }

    // All other event types are skipped here (narration events handled as fallback)
    i++;
  }

  return items;
}

// ─── Narration fallback rows ───────────────────────────────────────────────────

interface NarrationRow {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  seq: number;
  createdAt: string;
}

const FALLBACK_NARRATION_KINDS = new Set<string>([
  "system",
  "error",
  "inject_ack",
  "mode_line",
  "ladder",
  "escalation",
  "narrator",
  "auxiliary",
]);

const KNOWN_NARRATION_KINDS: NarrationKind[] = [
  "mode_line", "ladder", "escalation", "narrator",
  "system", "error", "inject_ack", "auxiliary",
];

function isNarrationKind(k: string): k is NarrationKind {
  return KNOWN_NARRATION_KINDS.includes(k as NarrationKind);
}

// ─── Phase section ────────────────────────────────────────────────────────────

interface PhaseSectionProps {
  phase: RunDetailPhase;
  isCurrentPhase: boolean;
  storyItems: StoryItem[];
  narrationFallbacks: NarrationRow[];
  autoScroll: boolean;
}

function PhaseStatusPill({ status }: { status: RunPhaseStatus }) {
  const token = PHASE_STATUS_COLOR[status];
  const labels: Record<RunPhaseStatus, string> = {
    pending: "pending",
    running: "running",
    awaiting_gate: "awaiting gate",
    awaiting_input: "awaiting input",
    completed: "done",
    failed: "failed",
    skipped: "skipped",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs ${token.bg} ${token.fg} border ${token.border}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${token.dot} flex-shrink-0`} aria-hidden="true" />
      {labels[status]}
    </span>
  );
}

function formatPhaseDuration(phase: RunDetailPhase): string {
  if (!phase.startedAt) return "";
  const end = phase.endedAt ? new Date(phase.endedAt) : new Date();
  const start = new Date(phase.startedAt);
  const secs = Math.round((end.getTime() - start.getTime()) / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function PhaseSection({
  phase,
  isCurrentPhase,
  storyItems,
  narrationFallbacks,
  autoScroll,
}: PhaseSectionProps) {
  const [expanded, setExpanded] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Only track expansion state after initial render
  const isTerminalPhase = phase.status === "completed" || phase.status === "failed" || phase.status === "skipped";
  const defaultExpanded = isCurrentPhase || !isTerminalPhase;

  // DS-3: auto-scroll in the active phase
  useEffect(() => {
    if (!autoScroll || !isCurrentPhase) return;
    if (bottomRef.current && typeof bottomRef.current.scrollIntoView === "function") {
      bottomRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [storyItems.length, narrationFallbacks.length, autoScroll, isCurrentPhase]);

  const phaseLabel =
    PHASE_DISPLAY_LABEL[phase.phase as keyof typeof PHASE_DISPLAY_LABEL] ?? phase.phase;
  const duration = formatPhaseDuration(phase);
  const isEmpty = storyItems.length === 0 && narrationFallbacks.length === 0;

  return (
    <section
      className="border border-zinc-800 rounded-sm overflow-hidden"
      data-testid={`phase-section-${phase.id}`}
      data-phase={phase.phase}
    >
      {/* Phase header */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-3 px-3 py-2 bg-zinc-900/60 text-left hover:bg-zinc-800/30 transition-colors focus-visible:outline focus-visible:outline-indigo-500"
        aria-expanded={expanded}
        aria-label={`Phase ${phaseLabel}`}
      >
        <span
          className={`text-xs text-zinc-500 transition-transform flex-shrink-0 ${expanded ? "rotate-90" : ""}`}
          aria-hidden="true"
        >
          ›
        </span>
        <span className="text-sm font-medium text-zinc-300 flex-1">{phaseLabel}</span>
        <PhaseStatusPill status={phase.status} />
        {duration && (
          <span className="text-xs text-zinc-600 font-mono flex-shrink-0">{duration}</span>
        )}
      </button>

      {/* Phase body */}
      {expanded && (
        <div className="p-3 space-y-2">
          {isEmpty && defaultExpanded && (
            <p className="text-xs text-zinc-600 italic px-1">Waiting for activity…</p>
          )}

          {/* Story items */}
          <ul role="log" aria-label={`${phaseLabel} activity`} className="list-none m-0 p-0 space-y-1.5">
            {storyItems.map((item) => (
              <li key={item.id}>
                <StoryItemRenderer item={item} />
              </li>
            ))}
          </ul>

          {/* Fallback narration rows — dim italic lines */}
          {narrationFallbacks.length > 0 && (
            <ul className="list-none m-0 p-0 space-y-0.5" aria-label={`${phaseLabel} system events`}>
              {narrationFallbacks.map((row) => {
                if (isNarrationKind(row.kind)) {
                  return (
                    <li key={row.id}>
                      <NarrationCard
                        kind={row.kind}
                        payload={row.payload}
                        seq={row.seq}
                        createdAt={row.createdAt}
                      />
                    </li>
                  );
                }
                return (
                  <li key={row.id} className="px-1 py-0.5 text-xs text-zinc-600 italic">
                    {String(row.payload["text"] ?? row.kind)}
                  </li>
                );
              })}
            </ul>
          )}

          <div ref={bottomRef} aria-hidden="true" />
        </div>
      )}
    </section>
  );
}

// ─── Reconnect banner (re-used from narration-stream pattern) ─────────────────

function ReconnectedBanner({ onDismiss }: { onDismiss: () => void }) {
  useEffect(() => {
    const id = setTimeout(onDismiss, 4000);
    return () => clearTimeout(id);
  }, [onDismiss]);

  return (
    <div
      className="flex items-center gap-2 px-3 py-1.5 bg-emerald-950/30 border border-emerald-800 rounded-sm text-xs text-emerald-400"
      role="status"
      aria-live="polite"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
      Reconnected
      <button
        className="ml-auto text-emerald-600 hover:text-emerald-400 focus-visible:outline focus-visible:outline-indigo-500"
        onClick={onDismiss}
        aria-label="Dismiss reconnected banner"
      >
        &#10005;
      </button>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export function StoryStream({
  phases,
  events,
  currentPhaseId,
  runStatus,
  runId,
  autoScroll = true,
}: StoryStreamProps) {
  const [showReconnected, setShowReconnected] = useState(false);

  // Listen for resync events (DS-9)
  useEffect(() => {
    function handleResync() {
      setShowReconnected(true);
    }
    window.addEventListener("arth:run:resync", handleResync);
    return () => window.removeEventListener("arth:run:resync", handleResync);
  }, []);

  // Build narration fallback rows from narration events
  const narrationFallbacksByPhase = useMemo(() => {
    const map = new Map<string, NarrationRow[]>();
    for (const e of events) {
      if (e.type !== "run.narration") continue;
      const narrationEvent = e as RunEvent & { type: "run.narration" };
      const phaseId = (narrationEvent as unknown as Record<string, unknown>)["phaseId"] as string | null;
      if (!phaseId) continue;
      if (!FALLBACK_NARRATION_KINDS.has((narrationEvent as unknown as Record<string, unknown>)["kind"] as string)) continue;
      const rows = map.get(phaseId) ?? [];
      const id = String(
        (narrationEvent as unknown as Record<string, unknown>)["id"] ??
          `narr-${phaseId}-${e.seq}`
      );
      if (!rows.find((r) => r.id === id)) {
        rows.push({
          id,
          kind: String((narrationEvent as unknown as Record<string, unknown>)["kind"] ?? ""),
          payload: (narrationEvent as unknown as Record<string, unknown>)["payload"] as Record<string, unknown> ?? {},
          seq: e.seq,
          createdAt: e.at,
        });
        map.set(phaseId, rows);
      }
    }
    return map;
  }, [events]);

  // Build story items per phase using the aggregation pipeline
  const storyItemsByPhase = useMemo(() => {
    const map = new Map<string, StoryItem[]>();
    for (const phase of phases) {
      map.set(phase.id, aggregate(events, phase.id, runId));
    }
    return map;
  }, [events, phases, runId]);

  const isTerminal = runStatus === "completed" || runStatus === "failed" || runStatus === "cancelled";

  return (
    <div
      className="space-y-2"
      data-testid="story-stream"
      role="log"
      aria-label="Run story stream"
    >
      {showReconnected && (
        <ReconnectedBanner onDismiss={() => setShowReconnected(false)} />
      )}

      {phases.length === 0 && (
        <div className="px-3 py-6 text-center text-xs text-zinc-600">
          Waiting for phases to start…
        </div>
      )}

      {phases.map((phase) => (
        <PhaseSection
          key={phase.id}
          phase={phase}
          isCurrentPhase={phase.id === currentPhaseId}
          storyItems={storyItemsByPhase.get(phase.id) ?? []}
          narrationFallbacks={narrationFallbacksByPhase.get(phase.id) ?? []}
          autoScroll={autoScroll}
        />
      ))}

      {/* Terminal status note */}
      {isTerminal && phases.length > 0 && (
        <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-zinc-500 border-t border-zinc-800">
          <span>Mission {runStatus}</span>
        </div>
      )}
    </div>
  );
}
