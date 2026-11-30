import "server-only";
import type { Phase } from "../phase-map";

export type { Phase };
export type NodeKind = "toolkit-skill" | "claude-skill" | "third-party" | "agent" | "naked";
export type NodeStatus = "pending" | "active" | "done" | "error";

export interface PhaseSummary {
  status: NodeStatus;
  agentCount: number;
}

/** One turn in the human↔Claude conversation thread, in true span order. */
export interface ConversationTurn {
  speaker: "you" | "claude";
  text: string;
}

export interface ToolBreakdownEntry {
  tool: string;
  count: number;
  durationMs: number;
  // NOTE: per-tool cost and tokens are not available in OTEL data — intentionally omitted.
}

export interface ChildAgentInvocation {
  subagentType: string;       // from Task input.subagent_type
  prompt: string | null;      // from Task input.prompt, truncated to 200 chars
  description: string | null; // from Task input.description (short summary)
  durationMs: number;         // Task span's own duration_ms
  outcome: string | null;     // from Task span's tool.output_summary, truncated to 200 chars
  startNs: number;            // for ordering in drawer (ascending = execution order)
  // Highlights mined from SendMessage spans addressed to this agent (team
  // orchestration: TeamCreate/TaskCreated/SendMessage). The `summary` field of
  // each inbound message — what this agent was told/asked, in one line each.
  messages?: string[];
  // NOTE: subagent's internal tool usage / files touched / sub-tasks are not available —
  // they live in a child trace tree not linked via parent_span_id.
  // (Needs parent_span_id propagation in the toolkit OTEL hook.)
}

export interface AgentNode {
  id: string;
  kind: NodeKind;
  label: string;
  slug: string;
  phase: Phase;
  order: number;                     // 1-indexed chronological order across the session
  startNs: number;                   // unit's first span start_ns — for native-cost correlation
  model: string | null;
  modelTier: string | null;          // from spans.agent_cost_tier — overrides trace-level model when present
  durationMs: number;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  status: NodeStatus;
  spanCount: number;
  toolErrorCount: number;                           // tool failures within unit (not an error signal — normal execution)
  toolCounts: Array<{ tool: string; n: number }>;   // top-6 for DAG card
  toolBreakdown: ToolBreakdownEntry[];               // full list for detail drawer
  taskSubject: string | null;        // first non-null spans.task_subject in the unit, truncated to 100 chars
  userPromptText: string | null;     // first user.prompt_full / user.answer in the unit (the actual ask)
  responseText: string | null;       // last session.response output.teaser (the final assistant outcome)
  assistantText: string | null;      // last assistant.message_teaser as a fallback summary
  updates: string[];                 // Claude's progress updates in order (the "story")
  conversation: ConversationTurn[];  // interleaved you↔Claude turns in true span order (rolling latest)
  questions: string[];               // AskUserQuestion prompts Claude weighed with the user, in order
  filesTouched: string[];            // deduped file paths from Read/Edit/Write/Glob tool spans, capped at 20
  outcomeSummary: string | null;     // best-effort one-liner: commit msg > "Edited N files" > first Bash description > null
  childAgents: ChildAgentInvocation[];  // Task subagents dispatched from this unit, ordered by startNs
  traceId: string;
  // ─── CAP Phase 5: owner attribution + per-model cost ─────────────────────
  /** Owner bucket from turn_cost_facts — TK | CC | 3P | UC | ? | null (no facts yet). */
  ownerBucket: string | null;
  /**
   * Per-model cost breakdown from turn_cost_facts.
   * Map serialised as an array for JSON-safe cross-server→client transfer.
   * Each entry: [modelTier, costUsd]. Null when no facts exist for the unit.
   */
  perModelCost: Array<{ modelTier: string | null; costUsd: number }> | null;
  // Hierarchy fields — set by post-pass merge
  parentNodeId: string | null;       // child agent → its parent skill node id; null for top-level
  childNodeIds: string[];            // parent skill → ordered list of child node ids
  turnIdx: number | null;            // 1-indexed position within parent; null for top-level
}

export interface AgentEdge {
  from: string;
  to: string;
}

export interface SessionInsight {
  id: string;
  severity: "good" | "watch" | "concern";
  title: string;
  description: string;
  suggestion: string | null;
  metric?: string;
}

export interface SessionAgentDag {
  sessionId: string;
  title: string;
  status: "active" | "completed" | "errored";
  totalDurationMs: number;
  totalCostUsd: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  totalCacheReadTokens: number | null;
  totalCacheWriteTokens: number | null;
  dominantModel: string | null;
  phases: {
    discover?: PhaseSummary;
    plan: PhaseSummary;
    build: PhaseSummary;
    test: PhaseSummary;
    review: PhaseSummary;
    other?: PhaseSummary;
  };
  nodes: AgentNode[];
  edges: AgentEdge[];
  insights: SessionInsight[];
}
