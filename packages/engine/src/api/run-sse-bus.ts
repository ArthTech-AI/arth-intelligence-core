/**
 * Run event bus — typed in-process pub/sub for orchestrate-tab run streaming.
 *
 * Parallel to ArthEventBus (sse-bus.ts) but keyed on run_id and project_id.
 * Phase 1 foundation only — subscriber surfaces are wired in Phase 3.
 *
 * Invariants (same as ArthEventBus):
 *   - In-process singleton for v1; swap to Redis pub/sub when horizontally scaled.
 *   - Monotonic seq per run_id starting at 1.
 *   - resync is a server-internal plumbing event, NOT a narration-card variant (DS-9).
 *
 * NarrationKind covers all run_narration.kind values including DS-15 'auxiliary'.
 * 'resync_marker' is excluded from NarrationKind — it is plumbing (DS-9).
 */

import { EventEmitter } from "eventemitter3";

// ─── Narration kind (discriminates run.narration events) ─────────────────────

export type NarrationKind =
  | "mode_line"
  | "ladder"
  | "escalation"
  | "narrator"
  | "system"
  | "error"
  | "inject_ack"
  | "auxiliary" // DS-15: extra-check agent findings
  | "narrator_unavailable"; // #88: narrator failure signal

// ─── Gate types ───────────────────────────────────────────────────────────────

export type GateType = "plan_approval" | "ship_confirmation" | "redteam_verdict";

// ─── Run event types ──────────────────────────────────────────────────────────

export type RunEventType =
  | "run.phase.started"
  | "run.phase.ended"
  | "run.narration"
  | "run.question.opened"
  | "run.question.answered"
  | "run.gate.requested"
  | "run.tool.event"
  | "run.terminal"
  | "run.plan.amended"           // DS-14: plan amend-in-place
  | "run.assistant.text"         // #91: assistant natural-language commentary
  | "run.assistant.tool_use"     // #91: assistant initiates a tool call
  | "run.assistant.tool_result"  // #91: tool result attached post-completion
  | "run.agent.spawned"          // #91: Task tool spawned a subagent
  | "run.phase.report"           // #91: structured artifact summary at phase end
  | "resync";                    // server-internal reconnect hint — NOT a narration card variant

// ─── Base shape ───────────────────────────────────────────────────────────────

export interface RunBaseEvent {
  type: RunEventType;
  runId: string;
  /** Monotonic per run — set by publish(). */
  seq: number;
  /** ISO8601 publish timestamp. */
  at: string;
}

// ─── Concrete event types ─────────────────────────────────────────────────────

export interface RunPhaseStartedEvent extends RunBaseEvent {
  type: "run.phase.started";
  phaseId: string;
  phase: string;
  phaseIdx: number;
}

export interface RunPhaseEndedEvent extends RunBaseEvent {
  type: "run.phase.ended";
  phaseId: string;
  phase: string;
  phaseIdx: number;
  status: "completed" | "failed" | "skipped";
  durationMs: number | null;
  costUsd: number | null;
}

export interface RunNarrationEvent extends RunBaseEvent {
  type: "run.narration";
  phaseId: string | null;
  kind: NarrationKind;
  payload: Record<string, unknown>;
  narrationSeq: number; // bigserial from run_narration table
}

export interface RunQuestionOpenedEvent extends RunBaseEvent {
  type: "run.question.opened";
  questionId: string;
  phaseId: string;
  question: string;
  choices: string[] | null;
  defaultChoice: string | null;
  multiSelect?: boolean | null;
  expiresAt: string | null;
}

export interface RunQuestionAnsweredEvent extends RunBaseEvent {
  type: "run.question.answered";
  questionId: string;
  phaseId: string;
  answer: string;
}

export interface RunGateRequestedEvent extends RunBaseEvent {
  type: "run.gate.requested";
  phaseId: string;
  gateType: GateType;
}

export interface RunToolEvent extends RunBaseEvent {
  type: "run.tool.event";
  phaseId: string | null;
  subtype: "pre_tool_use" | "post_tool_use";
  toolName: string;
  /** Raw hook payload from SDK PreToolUse / PostToolUse. Phase 2 populates. */
  hookPayload: Record<string, unknown>;
}

export interface RunTerminalEvent extends RunBaseEvent {
  type: "run.terminal";
  status: "completed" | "failed" | "cancelled";
  reason: string | null;
  costUsd: number | null;
}

export interface RunPlanAmendedEvent extends RunBaseEvent {
  type: "run.plan.amended";
  scopeHashBefore: string;
  scopeHashAfter: string;
  affectedPhases: string[];
  diffSummary: string;
}

// ─── #91: Live story event types ─────────────────────────────────────────────

/**
 * Assistant's natural-language commentary block (#91).
 * One event per text block in an assistant message.
 */
export interface RunAssistantTextEvent extends RunBaseEvent {
  type: "run.assistant.text";
  phaseId: string;
  /** The actual assistant text block content. */
  text: string;
}

/**
 * Assistant initiates a tool call (#91).
 * Emitted for every tool_use block in an assistant message.
 */
export interface RunAssistantToolUseEvent extends RunBaseEvent {
  type: "run.assistant.tool_use";
  phaseId: string;
  /** SDK tool_use_id — correlates with run.assistant.tool_result. */
  toolUseId: string;
  /** Tool name e.g. "Read" | "Write" | "Bash" | "Task" | etc. */
  toolName: string;
  /**
   * Smart short summary of the input:
   *   - Read/Write/Edit: file_path basename + line (e.g. "auth.py:113")
   *   - Bash: first 80 chars of command
   *   - Glob: pattern
   *   - Grep: pattern + path
   *   - Task: subagent_type + description (60 chars)
   *   - default: "{key1, key2, ...}"
   */
  inputSummary: string;
  /**
   * Client-side grouping key — non-null for read-only burst tools (Read, Glob)
   * so the UI can collapse consecutive reads into one card.
   * Format: "read-burst-<phaseId>".
   */
  groupKey: string | null;
}

/**
 * Tool result attached after tool execution (#91).
 * Emitted for every tool_result block in a user message following tool_use.
 */
export interface RunAssistantToolResultEvent extends RunBaseEvent {
  type: "run.assistant.tool_result";
  phaseId: string;
  /** Matches toolUseId in the preceding run.assistant.tool_use event. */
  toolUseId: string;
  /** False when the tool returned an error. */
  ok: boolean;
  /** First 200 chars of result text; null for binary/large/empty results. */
  resultPreview: string | null;
}

/**
 * A Task tool spawned a subagent (#91).
 * Emitted IN ADDITION to run.assistant.tool_use for Task tool calls so the UI
 * can render a section header rather than an ordinary tool row.
 */
export interface RunAgentSpawnedEvent extends RunBaseEvent {
  type: "run.agent.spawned";
  phaseId: string;
  /** Matches the Task tool's tool_use_id. */
  toolUseId: string;
  /** e.g. "general-purpose" | "code-reviewer" | "frontend" */
  subagentType: string;
  /** input.description truncated to 120 chars. */
  taskDescription: string;
}

// ─── Phase report ─────────────────────────────────────────────────────────────

/** Structured artifact summary emitted at the end of each phase (#91). */
export interface PhaseReport {
  /** Wall-clock seconds from phase start to SDK iterator exit. */
  durationSecs: number;
  /** Deduped file paths touched by Write / Edit tool_uses. */
  filesWritten: string[];
  /** Count of Read tool_uses during the phase. */
  filesRead: number;
  /** Count of Bash tool_uses during the phase. */
  bashCommands: number;
  /** Subagents spawned via Task tool. */
  agentsSpawned: { subagentType: string; description: string }[];
  // ── Per-phase best-effort fields (null when not applicable / not derivable) ──
  /** /planning: first H2 heading from final assistant text or plan file. */
  planSummary: string | null;
  /** /qa: test count parsed from Bash results. */
  testsRun: number | null;
  /** /qa: failure count parsed from Bash results. */
  testsFailed: number | null;
  /** /review_pr or /ship: PR URL from Bash output or assistant text. */
  prUrl: string | null;
  /** /ship: git commit count parsed from Bash output. */
  commitCount: number | null;
  /** /ship: branch name from Bash output or assistant text. */
  branch: string | null;
}

/**
 * Emitted at clean phase end (before run.phase.ended) with a structured
 * artifact summary (#91). Also persisted to run_phases.report (jsonb).
 */
export interface RunPhaseReportEvent extends RunBaseEvent {
  type: "run.phase.report";
  phaseId: string;
  phase: string;
  report: PhaseReport;
}

/** Server-internal resync signal on reconnect — triggers client refetch. DS-9: not a card variant. */
export interface RunResyncEvent extends RunBaseEvent {
  type: "resync";
  scope: "run" | "project";
  currentSeq: number;
}

// ─── Discriminated union ──────────────────────────────────────────────────────

export type RunEvent =
  | RunPhaseStartedEvent
  | RunPhaseEndedEvent
  | RunNarrationEvent
  | RunQuestionOpenedEvent
  | RunQuestionAnsweredEvent
  | RunGateRequestedEvent
  | RunToolEvent
  | RunTerminalEvent
  | RunPlanAmendedEvent
  | RunAssistantTextEvent
  | RunAssistantToolUseEvent
  | RunAssistantToolResultEvent
  | RunAgentSpawnedEvent
  | RunPhaseReportEvent
  | RunResyncEvent;

/**
 * Input shape — caller omits seq + at; publish() assigns them.
 *
 * Distributive conditional preserves the discriminated union (same pattern as
 * ArthEventBus — plain Omit on a union collapses to common keys only).
 */
export type RunEventInput = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

// ─── Run summary update (project-level wildcard stream) ───────────────────────
// Only emitted on the per-projectId channel, not the per-runId channel.
// Carries a lightweight summary for the run-list view — not a full RunEvent.

export interface RunSummaryUpdate {
  runId: string;
  projectId: string;
  status: string;
  currentPhase: string | null;
  costUsd: number | null;
  updatedAt: string;
}

// ─── Channel helpers ──────────────────────────────────────────────────────────

const RUN_CHANNEL = (runId: string): string => `run:${runId}`;
const PROJECT_RUNS_CHANNEL = (projectId: string): string => `project:${projectId}:runs`;

// ─── Bus ──────────────────────────────────────────────────────────────────────

export class RunEventBus {
  private emitter = new EventEmitter();
  private seqByRun = new Map<string, number>();

  /**
   * Publish a RunEvent to subscribers. Assigns a monotonic seq per run_id and
   * stamps `at` with the current ISO timestamp. Returns the resolved event so
   * tests can assert the assigned seq.
   */
  publish(input: RunEventInput): RunEvent {
    const nextSeq = (this.seqByRun.get(input.runId) ?? 0) + 1;
    this.seqByRun.set(input.runId, nextSeq);
    const event: RunEvent = {
      ...input,
      seq: nextSeq,
      at: new Date().toISOString(),
    } as RunEvent;
    // Per-run listeners (detail view).
    this.emitter.emit(RUN_CHANNEL(input.runId), event);
    return event;
  }

  /**
   * Publish a lightweight run-summary update to the per-project wildcard channel.
   * Used by /api/stream/projects/:projectId/runs/stream (run list view).
   * Does NOT emit on the per-run channel — callers publish via publish() for that.
   */
  publishSummary(projectId: string, summary: RunSummaryUpdate): void {
    this.emitter.emit(PROJECT_RUNS_CHANNEL(projectId), summary);
  }

  /**
   * Subscribe to events for a single run. Returns an unsubscribe fn.
   * Use this for /api/stream/runs/:runId.
   */
  subscribeRun(runId: string, listener: (e: RunEvent) => void): () => void {
    this.emitter.on(RUN_CHANNEL(runId), listener);
    return () => this.emitter.off(RUN_CHANNEL(runId), listener);
  }

  /**
   * Subscribe to run-summary updates for a project. Returns an unsubscribe fn.
   * Use this for /api/stream/projects/:projectId/runs/stream.
   */
  subscribeProject(projectId: string, listener: (s: RunSummaryUpdate) => void): () => void {
    this.emitter.on(PROJECT_RUNS_CHANNEL(projectId), listener);
    return () => this.emitter.off(PROJECT_RUNS_CHANNEL(projectId), listener);
  }

  /**
   * Current seq for a run — useful for reconnect logic / tests.
   * Returns 0 if no events have been published for this run yet.
   */
  currentSeq(runId: string): number {
    return this.seqByRun.get(runId) ?? 0;
  }

  /** Listener count for a run channel (undefined = project channel). */
  listenerCount(runId?: string, projectId?: string): number {
    if (runId) return this.emitter.listenerCount(RUN_CHANNEL(runId));
    if (projectId) return this.emitter.listenerCount(PROJECT_RUNS_CHANNEL(projectId));
    return 0;
  }

  /** Test helper — drop all state. Do NOT call in production code paths. */
  reset(): void {
    this.emitter.removeAllListeners();
    this.seqByRun.clear();
  }
}

// ─── Process singleton ────────────────────────────────────────────────────────

// NOTE: We use `globalThis` instead of a module-level variable so the singleton
// survives Next.js/webpack bundling each route-handler separately. webpack may
// inline this module into multiple JS chunks (one per API route), each with its
// own module scope. `globalThis` is shared across ALL modules in the same Node.js
// process, which is exactly what we need for the in-process SSE bus to bridge
// the runner (API routes) and the SSE stream subscriber (streaming routes).
const GLOBAL_BUS_KEY = "__arth_run_event_bus__";

export function getRunEventBus(): RunEventBus {
  const g = globalThis as Record<string, unknown>;
  // NOTE: Do NOT use `instanceof RunEventBus` here — webpack may bundle this
  // module multiple times (once per API route entry point), giving each bundle
  // its own `RunEventBus` class definition. An `instanceof` check across bundles
  // always returns false even for the same object, causing each bundle to create
  // and overwrite the singleton. A duck-type check on a private marker property
  // avoids this cross-bundle instanceof failure.
  const existing = g[GLOBAL_BUS_KEY];
  const existingMarker = existing
    ? (existing as Record<string, unknown>)["__arthBusMarker"]
    : undefined;
  if (!existing || existingMarker !== GLOBAL_BUS_KEY) {
    const bus = new RunEventBus();
    // Stamp the marker so any bundle's duck-type check recognises this instance.
    (bus as unknown as Record<string, unknown>)["__arthBusMarker"] = GLOBAL_BUS_KEY;
    g[GLOBAL_BUS_KEY] = bus;
  }
  return g[GLOBAL_BUS_KEY] as RunEventBus;
}

/** Test helper — replace the singleton (or clear it). */
export function setRunEventBusForTesting(bus: RunEventBus | null): void {
  const g = globalThis as Record<string, unknown>;
  if (bus === null) {
    delete g[GLOBAL_BUS_KEY];
  } else {
    g[GLOBAL_BUS_KEY] = bus;
  }
}
