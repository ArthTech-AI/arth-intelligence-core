/**
 * Orchestrate → OTel Bridge (#97)
 *
 * Translates SDK message events from an orchestrate run into the same
 * spans / traces / session_segments rows that OTel ingestion produces for
 * normal Claude Code CLI sessions. This makes orchestrate runs visible in
 * Hub / DAG / Story / scoring exactly like terminal sessions.
 *
 * SAFETY GUARDRAILS — DO NOT REMOVE:
 *   1. Every span_id and trace_id starts with `syn_` so the namespace can
 *      never collide with OTel-emitted UUIDs.
 *   2. Every row has `attributes.source = 'orchestrate'` so queries can
 *      distinguish synthesized rows from OTel-native rows.
 *   3. The bridge ONLY writes new rows. It never updates or deletes
 *      OTel-native data.
 *   4. The bridge is feature-flagged: ARTH_ORCHESTRATE_OTEL_BRIDGE=1 to
 *      enable, otherwise it's a no-op.
 *
 * The state machine:
 *
 *   run start          → push run-root span (no parent)
 *   phase start        → push phase span (parent = run-root)
 *   tool_use (Task)    → push agent span + tool span (parent = phase or
 *                        active agent)
 *   tool_use (other)   → push tool span (parent = active agent or phase)
 *   tool_result        → close matching tool span (set end_ns + status)
 *   assistant message  → record model + token usage on the active span
 *   phase end          → close phase span
 *   run end            → close run-root span, write trace aggregate, write
 *                        session_segment row
 */

import type { EngineDb } from "../state/db.js";
import { spans, traces, sessionSegments } from "../state/schema.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BridgeInit {
  /** SDK session_id reported by the SDK. Becomes spans.trace_id base + sessions row. */
  sdkSessionId: string;
  /** Run id from runs table. Used to namespace span ids and link back. */
  runId: string;
  /** Project id (path) for trace + segment rows. Matches what OTel ingestion uses. */
  projectId: string;
  /** Run goal — recorded as task_subject on the run-root span. */
  goal: string;
}

interface OpenSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startNs: bigint;
  attributes: Record<string, unknown>;
  /** Optional: tool_use_id this span was opened for, used by tool_result close. */
  toolUseId?: string;
  /** Optional: span kind (run | phase | agent | tool) for state-machine logic. */
  kind: "run" | "phase" | "agent" | "tool";
  /** Optional fields populated for tool spans. */
  agentName?: string | null;
  skillName?: string | null;
  taskSubject?: string | null;
}

interface ClosedSpan extends OpenSpan {
  endNs: bigint;
  durationMs: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function nowNs(): bigint {
  // BigInt nanoseconds since epoch. process.hrtime.bigint() is monotonic but
  // not anchored to wall clock — we use Date.now() * 1e6 for absolute time.
  return BigInt(Date.now()) * 1_000_000n;
}

function shortHash(input: string): string {
  // Lightweight non-crypto hash for span/trace id derivation. Adequate for
  // namespace uniqueness because run_id + counter already guarantees no
  // collision; this just keeps the id short.
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ─── Bridge ───────────────────────────────────────────────────────────────────

export class OrchestrateOtelBridge {
  private readonly traceId: string;
  private readonly runRootSpanId: string;
  private readonly init: BridgeInit;
  private readonly stack: OpenSpan[] = [];
  private readonly closed: ClosedSpan[] = [];
  private readonly toolUseIdToSpanId = new Map<string, string>();
  private spanCounter = 0;
  private readonly startedAtNs: bigint;

  /** Aggregated token usage across all assistant messages in this run. */
  private inputTokens = 0n;
  private outputTokens = 0n;
  private cacheReadTokens = 0n;
  private cacheWriteTokens = 0n;
  private model: string | null = null;

  constructor(init: BridgeInit) {
    this.init = init;
    this.startedAtNs = nowNs();
    // trace_id is deterministic from run_id so re-runs of the bridge produce
    // the same trace_id (idempotent INSERTs via ON CONFLICT DO NOTHING).
    this.traceId = `syn_trace_${shortHash(init.runId)}_${init.runId.slice(-8)}`;
    this.runRootSpanId = this.nextSpanId("run");
    // Push the run-root onto the stack
    this.stack.push({
      spanId: this.runRootSpanId,
      parentSpanId: null,
      name: `run: ${init.goal.slice(0, 60)}`,
      startNs: this.startedAtNs,
      attributes: {
        source: "orchestrate",
        "run.id": init.runId,
        "run.goal": init.goal,
        "session.id": init.sdkSessionId,
        "project.id": init.projectId,
      },
      kind: "run",
      taskSubject: init.goal.slice(0, 200),
    });
  }

  private nextSpanId(kind: string): string {
    this.spanCounter += 1;
    return `syn_${kind}_${this.init.runId.slice(-8)}_${this.spanCounter.toString(36)}`;
  }

  // ─── Public state-machine handlers ─────────────────────────────────────────

  onPhaseStart(phaseName: string): void {
    const parent = this.activeContainer();
    const span: OpenSpan = {
      spanId: this.nextSpanId("phase"),
      parentSpanId: parent?.spanId ?? null,
      name: `phase: ${phaseName}`,
      startNs: nowNs(),
      attributes: {
        source: "orchestrate",
        "phase.name": phaseName,
        "event.type": "phase",
      },
      kind: "phase",
      skillName: phaseName,
    };
    this.stack.push(span);
  }

  onPhaseEnd(phaseName: string): void {
    // Pop everything down to and including the phase span. Defensive — agents
    // and tools should already be closed by their own events; this is a guard.
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      if (top.kind === "phase" && top.attributes["phase.name"] === phaseName) {
        this.closeTop();
        return;
      }
      // unmatched leftover span (agent/tool not closed) — close it as best-effort
      if (top.kind === "run") return; // never pop the run root here
      this.closeTop();
    }
  }

  /**
   * Called for each tool_use block inside an assistant message.
   * If toolName === 'Task', also opens an agent span as the parent.
   */
  onToolUse(opts: {
    toolUseId: string;
    toolName: string;
    inputSummary: string;
    parentToolUseId?: string | null;
  }): void {
    // If parentToolUseId points to a Task we have on the stack, scope this
    // tool to that agent (sub-agent spans). Otherwise scope to active phase.
    let parentSpan: OpenSpan | null = null;
    if (opts.parentToolUseId) {
      const parentSpanId = this.toolUseIdToSpanId.get(opts.parentToolUseId);
      if (parentSpanId) {
        parentSpan = this.findOpenSpan(parentSpanId);
      }
    }
    if (!parentSpan) parentSpan = this.activePhaseOrAgent();

    if (opts.toolName === "Task") {
      // Open an agent span. The Task tool itself becomes a child of the agent
      // span so the DAG renders agent → tool hierarchy.
      const agentSpanId = this.nextSpanId("agent");
      const agentSpan: OpenSpan = {
        spanId: agentSpanId,
        parentSpanId: parentSpan?.spanId ?? null,
        name: `agent: ${opts.inputSummary.slice(0, 60)}`,
        startNs: nowNs(),
        attributes: {
          source: "orchestrate",
          "event.type": "agent",
          "agent.tool_use_id": opts.toolUseId,
        },
        kind: "agent",
        toolUseId: opts.toolUseId,
        agentName: "Task",
      };
      this.stack.push(agentSpan);
      this.toolUseIdToSpanId.set(opts.toolUseId, agentSpanId);
      return; // the Task tool's span IS the agent span; don't double-open
    }

    const toolSpanId = this.nextSpanId("tool");
    const toolSpan: OpenSpan = {
      spanId: toolSpanId,
      parentSpanId: parentSpan?.spanId ?? null,
      name: `tool: ${opts.toolName}`,
      startNs: nowNs(),
      attributes: {
        source: "orchestrate",
        "event.type": "tool",
        "tool.name": opts.toolName,
        "tool.input_summary": opts.inputSummary.slice(0, 500),
        "tool.use_id": opts.toolUseId,
      },
      kind: "tool",
      toolUseId: opts.toolUseId,
      agentName: parentSpan?.kind === "agent" ? parentSpan.agentName ?? null : null,
    };
    this.stack.push(toolSpan);
    this.toolUseIdToSpanId.set(opts.toolUseId, toolSpanId);
  }

  onToolResult(opts: { toolUseId: string; ok: boolean; resultPreview: string | null }): void {
    const spanId = this.toolUseIdToSpanId.get(opts.toolUseId);
    if (!spanId) return;
    const span = this.findOpenSpan(spanId);
    if (!span) return;
    span.attributes["tool.ok"] = opts.ok;
    if (!opts.ok) {
      span.attributes["_status_code"] = "ERROR";
    }
    if (opts.resultPreview) {
      span.attributes["tool.result_preview"] = opts.resultPreview.slice(0, 500);
    }
    // Close this span and any spans above it on the stack until we reach it.
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      if (top.spanId === spanId) {
        this.closeTop();
        return;
      }
      if (top.kind === "run" || top.kind === "phase") return; // safety
      this.closeTop();
    }
  }

  /**
   * Captures model + usage from an assistant message. Aggregated to the
   * trace level — not stored per-span (we don't have per-block usage).
   */
  onAssistantUsage(opts: {
    model?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
  }): void {
    if (opts.model) this.model = opts.model;
    if (opts.inputTokens) this.inputTokens += BigInt(opts.inputTokens);
    if (opts.outputTokens) this.outputTokens += BigInt(opts.outputTokens);
    if (opts.cacheReadTokens) this.cacheReadTokens += BigInt(opts.cacheReadTokens);
    if (opts.cacheWriteTokens) this.cacheWriteTokens += BigInt(opts.cacheWriteTokens);
  }

  /**
   * Flush bridge state to the database. Idempotent — uses ON CONFLICT
   * DO NOTHING on every primary key insert. Safe to call multiple times.
   */
  async flush(db: EngineDb, opts: { runStatus: "completed" | "failed" | "cancelled"; costUsd: number }): Promise<void> {
    // Close any spans still open on the stack.
    while (this.stack.length > 0) this.closeTop();

    if (this.closed.length === 0) return;

    const endedAtNs = this.closed.reduce(
      (max, s) => (s.endNs > max ? s.endNs : max),
      this.startedAtNs,
    );
    const startedAt = new Date(Number(this.startedAtNs / 1_000_000n));
    const endedAt = new Date(Number(endedAtNs / 1_000_000n));
    const durationMs = Number((endedAtNs - this.startedAtNs) / 1_000_000n);

    // NOTE: sessions_v1 rows are written by RunRunner.onSessionId for each
    // phase, and their terminal status is swept by RunRunner._terminateRun
    // on run end. The bridge only owns spans/traces/segments — the
    // observability surface that materialises from in-process SDK events.

    // 1. Write trace row (UPSERT — re-runs of the bridge are idempotent)
    await db
      .insert(traces)
      .values({
        traceId: this.traceId,
        sessionId: this.init.sdkSessionId,
        projectId: this.init.projectId,
        tool: "claude-code",
        outcome: opts.runStatus === "completed" ? "completed" : opts.runStatus === "cancelled" ? "abandoned" : "errored",
        outcomeSource: "inferred",
        errorCount: 0,
        durationMs,
        spanCount: this.closed.length,
        agentCount: this.closed.filter((s) => s.kind === "agent").length,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        cacheReadTokens: this.cacheReadTokens,
        cacheWriteTokens: this.cacheWriteTokens,
        model: this.model,
        costUsd: opts.costUsd,
        costSource: "native_exact",
        lastSpanAt: endedAt,
        startedAt,
        endedAt,
        attributes: {
          source: "orchestrate",
          "run.id": this.init.runId,
          "run.status": opts.runStatus,
        },
      })
      .onConflictDoNothing({ target: traces.traceId });

    // 2. Write all spans (bulk)
    const spanRows = this.closed.map((s) => ({
      spanId: s.spanId,
      traceId: this.traceId,
      parentSpanId: s.parentSpanId,
      name: s.name,
      eventType: (s.attributes["event.type"] as string | undefined) ?? null,
      agentName: s.agentName ?? null,
      skillName: s.skillName ?? null,
      agentCostTier: null,
      taskSubject: s.taskSubject ?? null,
      durationMs: s.durationMs,
      startNs: s.startNs,
      endNs: s.endNs,
      attributes: s.attributes,
    }));
    if (spanRows.length > 0) {
      await db
        .insert(spans)
        .values(spanRows)
        .onConflictDoNothing({ target: spans.spanId });
    }

    // 3. Write session_segments row — single segment for the whole run, with
    // boundary_reason='synthesized' so the segmenter doesn't try to re-split.
    const segmentId = `syn_seg_${this.init.runId.slice(-8)}`;
    await db
      .insert(sessionSegments)
      .values({
        id: segmentId,
        sessionId: this.init.sdkSessionId,
        projectId: this.init.projectId,
        segmentIdx: 0,
        startedAt,
        endedAt,
        lastActivityAt: endedAt,
        boundaryReason: "synthesized",
        spanCount: this.closed.length,
        traceIdsCsv: this.traceId,
        costUsd: opts.costUsd,
        durationMs,
        dominantSkill: this.dominantSkill(),
        manualOverride: 0,
        segmentationSource: "orchestrate",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing({ target: sessionSegments.id });
  }

  // ─── Internals ──────────────────────────────────────────────────────────────

  private closeTop(): void {
    const span = this.stack.pop();
    if (!span) return;
    const endNs = nowNs();
    const durationMs = Number((endNs - span.startNs) / 1_000_000n);
    this.closed.push({ ...span, endNs, durationMs });
  }

  private activeContainer(): OpenSpan | null {
    if (this.stack.length === 0) return null;
    return this.stack[this.stack.length - 1];
  }

  /** Returns the topmost open span that is a phase or agent — the natural parent for a tool. */
  private activePhaseOrAgent(): OpenSpan | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const s = this.stack[i];
      if (s.kind === "phase" || s.kind === "agent") return s;
    }
    return this.stack[0] ?? null;
  }

  private findOpenSpan(spanId: string): OpenSpan | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].spanId === spanId) return this.stack[i];
    }
    return null;
  }

  private dominantSkill(): string | null {
    const counts = new Map<string, number>();
    for (const s of this.closed) {
      const skill = s.skillName;
      if (skill) counts.set(skill, (counts.get(skill) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestCount = 0;
    for (const [skill, count] of counts) {
      if (count > bestCount) {
        best = skill;
        bestCount = count;
      }
    }
    return best;
  }
}
