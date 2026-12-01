import "server-only";
import { canonicalSkillName, isToolkitSkill, isThirdPartySkill, isModelName, isCcLocalCommand } from "@arth/shared";
import { inferPhase } from "../phase-map";
import type { Phase } from "../phase-map";
import type { NodeKind, NodeStatus, AgentNode, ToolBreakdownEntry, ConversationTurn, ChildAgentInvocation, PhaseSummary } from "./types";

// ─── Helpers ──────────────────────────────────────────────────────────────────

export const MAX_TOOL_COUNTS = 6;

export function normalizeModel(model: string | null): string | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (m.includes("opus-4-7")) return "Opus 4.7";
  if (m.includes("opus-4")) return "Opus 4";
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet-4-6")) return "Sonnet 4.6";
  if (m.includes("sonnet-4-5")) return "Sonnet 4.5";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku-4-5")) return "Haiku 4.5";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("gpt-4")) return "GPT-4";
  if (m.includes("gpt-3")) return "GPT-3.5";
  return model;
}

// Resolve "effective skill" — handles legacy spans where skill.name landed in
// the agent_name column (migration 0002 backfilled agent_name from attributes
// when the agent.name attribute was missing). If agent_name matches a known
// toolkit skill and skill_name is null, treat agent_name as the skill.
// Hook artifacts that are NOT real skills. The toolkit's otel hook stamps
// skill.name="plugin" on /plugin-related + many lifecycle spans of plain
// conversations; "plugin" is not a skill (issue #169), so it must never form a
// skill unit — treat it as no-skill so its spans fold into the conversation.
const NON_SKILL_SENTINELS = new Set(["plugin"]);
function isNonSkill(name: string | null | undefined): boolean {
  return !!name && NON_SKILL_SENTINELS.has(name.trim().toLowerCase());
}

export function effectiveSkillName(skillName: string | null, agentName: string | null): string | null {
  // Canonicalise so "toolkit:qa"/"prime:fix" resolve identically to "qa"/"fix".
  // A model name in skill_name (watcher assistant-turn artifact) is NOT a skill,
  // and neither is the "plugin" hook sentinel.
  const skill = canonicalSkillName(skillName);
  if (skill && !isModelName(skill) && !isNonSkill(skill)) return skill;
  const agentSkill = canonicalSkillName(agentName);
  if (agentSkill && isToolkitSkill(agentSkill) && !isNonSkill(agentSkill)) return agentSkill;
  return null;
}

// classifyKind takes BOTH the canonical (bare) names — for the toolkit-registry
// check — AND the raw namespace-preserving names — for the third-party check
// (canonicalisation strips the namespace that third-party detection needs).
// isModelName (from @arth/shared) guards against the JSONL watcher naming each
// assistant-turn span after the model (jsonl-mapper.ts), which classify-owner
// then writes into spans.skill_name — otherwise rendering as a bogus
// "Ran the /claude-opus-4-8 skill" unit.

export function classifyKind(
  skillName: string | null,
  agentName: string | null,
  toolName: string | null,
  rawSkillName: string | null,
  rawAgentName: string | null,
): NodeKind {
  if (toolName === "Task") return "agent";
  const skill = effectiveSkillName(skillName, agentName);
  if (skill && isToolkitSkill(skill)) return "toolkit-skill";
  // Third-party plugin (e.g. "gstack:foo") — namespace/registry signal, works
  // without turn_cost_facts. The owner_bucket='3P' override in toAgentNode adds
  // the authoritative engine verdict on top for fact-bearing sessions.
  if (isThirdPartySkill(rawSkillName) || isThirdPartySkill(rawAgentName)) return "third-party";
  if (skill) return "claude-skill";
  if (agentName) return "agent";
  return "naked";
}

// Owner bucket derived from the node KIND — used by the native-first cost override
// so a unit's owner is consistent with how it's classified (no reliance on the
// watcher's mis-attributed turn_cost_facts owner). Returns null for "agent" (a
// sub-agent's owner is ambiguous from kind alone — keep whatever it had).
export function ownerBucketForKind(kind: NodeKind): string | null {
  switch (kind) {
    case "toolkit-skill": return "TK";
    case "third-party":   return "3P";
    case "claude-skill":  return "CC";
    case "naked":         return "DC";
    case "agent":         return null;
  }
}

export function unitKey(skillName: string | null, agentName: string | null, toolName: string | null): string {
  if (toolName === "Task") return `agent:task:${agentName ?? ""}`;
  const skill = effectiveSkillName(skillName, agentName);
  if (skill) return `skill:${skill}`;
  if (agentName) return `agent:${agentName}`;
  return "naked";
}

// Lifecycle/bookkeeping spans have no skill context and shouldn't fragment skill blocks.
// user.answer + assistant.message included so toolkit follow-ups (e.g. /implement asks
// "QA level?", user types "1") don't fragment the open skill into ghost naked units.
export const LIFECYCLE_SPAN_NAMES = new Set([
  "session.start", "session.response", "session.end", "session.prompt_stats",
  "user.prompt", "user.answer", "assistant.message",
  "notification", "instructions.loaded",
  "permission.request", "permission.granted", "permission.denied",
  // Context-compaction bookkeeping — emitted mid-skill when the conversation is
  // auto-compacted. No skill/agent, so without this they read as "naked" and
  // SPLIT a long skill (e.g. /implement) into multiple fragments. Lifecycle →
  // fold into the active unit. (Why /planning never fragmented: it never compacted.)
  "context.pre_compact", "context.post_compact",
]);

// Spans that are ALWAYS lifecycle regardless of skill_name or duration.
// These mark session boundaries and shouldn't fragment work units even when
// they ride along on a continuing skill or sit on a cross-trace boundary.
// Fixes the "ghost autopilot" bug: trace-2's orphan session.end with skill_name='autopilot'
// was creating a duplicate Autopilot unit instead of folding into the prior unit.
// assistant.message + user.prompt/answer are bookkeeping (Claude's text / the
// user's text) — NEVER their own work unit. They're ALWAYS lifecycle even when
// classify-owner stamps a skill_name onto them (the watcher's synthesized
// assistant-turn spans get skill_name='assistant.message'); without this they'd
// render as bogus "Assistant.message" units and fragment the real skill blocks.
// assistant.message + compaction are bookkeeping that must fold in even when
// classify-owner stamps a skill_name. NOTE: user.prompt / user.answer are NOT
// here — a user.prompt carries the Ask and must START its skill unit (with
// skill_name set), not fold into the previous unit.
export const ALWAYS_LIFECYCLE = new Set([
  "session.start", "session.response", "session.end",
  "assistant.message", "context.pre_compact", "context.post_compact",
]);

export function isLifecycleSpan(spanName: string, skillName: string | null, durationMs: number | null): boolean {
  if (ALWAYS_LIFECYCLE.has(spanName)) return true;
  // Model-named spans are watcher assistant-turn artifacts (jsonl-mapper names
  // each turn after the model). They carry cost but are NOT a skill/work unit —
  // treat as lifecycle so they fold into the active unit instead of spawning a
  // bogus "claude-opus-4-8" node.
  if (isModelName(spanName)) return true;
  // Sub-agent / task lifecycle events (agent.start, agent.idle, agent.stop,
  // task.created, task.completed, task.failed, …) are bookkeeping — they must
  // NEVER fragment the surrounding skill block. Structural prefix check (not an
  // enumerated list) so new agent.*/task.* event types are handled automatically.
  // Fixes the "Planning / Conversation / Planning / Conversation" shatter caused by
  // agent.idle (TeammateIdle) spans, which carry no skill and split the work unit.
  if (spanName.startsWith("agent.") || spanName.startsWith("task.")) return true;
  return LIFECYCLE_SPAN_NAMES.has(spanName) && !skillName && (!durationMs || durationMs === 0);
}

export function buildPhaseSummary(nodes: AgentNode[], phase: Phase): PhaseSummary {
  const phaseNodes = nodes.filter((n) => n.phase === phase);
  if (phaseNodes.length === 0) return { status: "pending", agentCount: 0 };
  if (phaseNodes.some((n) => n.status === "error")) return { status: "error", agentCount: phaseNodes.length };
  if (phaseNodes.some((n) => n.status === "active")) return { status: "active", agentCount: phaseNodes.length };
  if (phaseNodes.some((n) => n.status === "pending")) return { status: "pending", agentCount: phaseNodes.length };
  return { status: "done", agentCount: phaseNodes.length };
}

export function proportionInt(traceVal: bigint | null | undefined, weight: number): number | null {
  if (traceVal == null) return null;
  return Math.round(Number(traceVal) * weight);
}

function truncateWords(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.lastIndexOf(" ", maxLen);
  return (cut > 0 ? text.slice(0, cut) : text.slice(0, maxLen)) + "…";
}

export { truncateWords };

// The final response is surfaced as the Outcome card; Progress is the sequence of
// intermediate narration. The last Progress update is often the same text as the
// Outcome (assistant.message_teaser vs session.response of the same final turn), so
// showing both duplicates it. Drop a trailing update that the Outcome subsumes.
// Compares on a normalized lead window since the two are truncated at different caps.
export function dropOutcomeDuplicate(updates: string[], outcome: string | null): string[] {
  if (!outcome || updates.length === 0) return updates;
  const norm = (s: string) => s.replace(/…+$/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const out = norm(outcome);
  const last = norm(updates[updates.length - 1]!);
  if (last.length < 20) return updates;
  const lead = last.slice(0, 100);
  // last update is a prefix of the (longer, less-truncated) outcome → it's the same text.
  return out.startsWith(lead) ? updates.slice(0, -1) : updates;
}

// Drop a trailing Claude turn that the Outcome card subsumes (same final text in
// both places). Mirrors dropOutcomeDuplicate but for the typed conversation thread.
export function dropOutcomeTurn(conversation: ConversationTurn[], outcome: string | null): ConversationTurn[] {
  if (!outcome || conversation.length === 0) return conversation;
  const last = conversation[conversation.length - 1]!;
  if (last.speaker !== "claude") return conversation;
  const norm = (s: string) => s.replace(/…+$/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const lead = norm(last.text).slice(0, 100);
  if (lead.length < 20) return conversation;
  return norm(outcome).startsWith(lead) ? conversation.slice(0, -1) : conversation;
}

// Append a turn to the interleaved conversation thread. Dedups a consecutive
// repeat (same speaker + same text — teasers re-emit on retries) and keeps a
// rolling window of the latest turns so a long / live session stays bounded.
export const CONVERSATION_CAP = 60;
export function pushConversationTurn(arr: ConversationTurn[], speaker: ConversationTurn["speaker"], text: string): void {
  const t = text.trim();
  if (!t) return;
  const last = arr[arr.length - 1];
  if (last && last.speaker === speaker && last.text === t) return;
  arr.push({ speaker, text: t });
  if (arr.length > CONVERSATION_CAP) arr.shift();
}

// Parse tool.input_summary JSON safely; return the object or null.
export function parseInputSummary(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
}

/**
 * One string field of a tool input summary. The session-watcher stores only the
 * first 200 chars of the input (tool.input_preview), so the JSON is often cut
 * mid-value: fall back to a regex over the leading fields.
 */
export function inputField(raw: string | null | undefined, key: string): string | null {
  const parsed = parseInputSummary(raw);
  const v = parsed?.[key];
  if (typeof v === "string") return v;
  if (!raw) return null;
  const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  return m ? m[1].replace(/\\"/g, '"') : null;
}

// ─── Session-watcher spans (#296) ─────────────────────────────────────────────
// Sessions without the toolkit hook are synthesized by the engine's watcher from
// Claude Code transcripts (traces.tool = WATCHER_SYNTH_TOOL). Those spans carry
// no skill_name/agent_name columns, so the walk derives them:
//   - a sub-agent dispatch is a span named after the `Agent` tool (Claude Code's
//     current name for `Task`), handled exactly like a hook `Task` span;
//   - a skill starts at a slash-command prompt (<command-name>/x</command-name>,
//     except Claude Code's local commands like /model or /compact) or a `Skill`
//     tool call, and stays active until the next one (a mid-skill
//     user reply does not end it, as in hook sessions).

export const WATCHER_SYNTH_TOOL = "claude-code-jsonl-synth";

/** A watcher span that dispatches a sub-agent (Claude Code's `Agent` tool). */
export function isWatcherAgentDispatch(span: { spanName: string; toolName: string | null }): boolean {
  return span.toolName === "Agent" && span.spanName === "Agent";
}

/** Raw (namespaced) skill a watcher span starts, or null. */
export function watcherSkillMarker(span: {
  spanName: string;
  toolName: string | null;
  skillName: string | null;
  userPromptText: string | null;
  inputSummary: string | null;
}): string | null {
  if (span.skillName) return null;
  if (span.spanName === "user.prompt" && span.userPromptText) {
    const m = span.userPromptText.match(/<command-name>\/([^<\s]+)<\/command-name>/);
    // /model, /compact, /context … are Claude Code controls, not skills.
    if (m && !isCcLocalCommand(m[1])) return m[1];
  }
  if (span.toolName === "Skill" && span.spanName === "Skill") return inputField(span.inputSummary, "skill");
  return null;
}

export const FILE_TOOL_NAMES = new Set(["Read", "Edit", "Write", "Glob", "MultiEdit"]);

// Extract file path from a parsed input_summary object.
export function extractFilePath(obj: Record<string, unknown>): string | null {
  const fp = obj["file_path"] ?? obj["pattern"];
  return typeof fp === "string" && fp.length > 0 ? fp : null;
}

// Tier priority for picking the "best" agent_cost_tier across spans.
export const TIER_PRIORITY: Record<string, number> = { Opus: 3, Sonnet: 2, Haiku: 1 };

export function bestTier(current: string | null, candidate: string | null): string | null {
  if (!candidate || candidate === "unknown") return current;
  const norm = candidate.charAt(0).toUpperCase() + candidate.slice(1).toLowerCase();
  if (!current) return norm;
  return (TIER_PRIORITY[norm] ?? 0) >= (TIER_PRIORITY[current] ?? 0) ? norm : current;
}

// ─── Work-unit accumulator ────────────────────────────────────────────────────

export interface WorkUnit {
  traceId: string;
  kind: NodeKind;
  slug: string;
  label: string;
  key: string;
  durationMs: number;
  spanCount: number;
  toolErrorCount: number;
  toolAccum: Map<string, { count: number; durationMs: number }>;
  unitIdx: number;
  firstNs: number;   // first span start_ns — for native-cost-point → unit correlation
  // enrichment
  taskSubject: string | null;
  userPromptText: string | null;
  responseText: string | null;
  assistantText: string | null;
  fileFreq: Map<string, number>;   // file path → occurrence count
  bashCommands: Array<{ command: string; description: string | null }>;
  hasCommit: boolean;
  commitMsg: string | null;
  editCount: number;
  modelTier: string | null;
  childAgents: ChildAgentInvocation[];
  // Claude's own progress updates (assistant.message teasers) in order — its
  // real-time narration of what it's doing. Surfaced as the session "story".
  updates: string[];
  // Interleaved you↔Claude turns in true span order — the conversation thread.
  // Higher per-turn cap than `updates` (UI furls instead of cutting off).
  conversation: ConversationTurn[];
  // AskUserQuestion prompts Claude weighed with the user, in order — the
  // human-readable "what it asked" surfaced in the narrative (not a tool count).
  questions: string[];
  // Team-orchestration signals for enriching child agents post-walk.
  sendMessages: Array<{ to: string; summary: string }>;  // SendMessage to/summary
  agentLastNs: Map<string, number>;                       // agentType → last agent.start ns (for duration)
  // Agent-tool dispatches (the OTHER way sub-agents are launched): the dispatch
  // carries the task `description` and fires at the same instant as agent.start, so
  // it can be matched to a child agent by timestamp to show what it was asked.
  agentDispatches: Array<{ startNs: number; description: string }>;
  agentOutputs: Map<string, string>;                      // description → result status
  // CAP Phase 5: owner attribution + per-model cost from turn_cost_facts
  ownerBucket: string | null;
  perModelCostAccum: Map<string | null, number>;  // modelTier → costUsd sum
  hasFactData: boolean;  // true if any span in unit had a fact row
}

export function nodeStatusFromOutcome(outcome: string | null, endedAt: Date | null): NodeStatus {
  if (outcome === "errored") return "error";
  if (outcome === "completed") return "done";
  // outcome is null — trace still in flight
  return endedAt === null ? "active" : "done";
}

export function deriveOutcomeSummary(unit: WorkUnit): string | null {
  if (unit.hasCommit && unit.commitMsg) {
    return truncateWords(unit.commitMsg, 80);
  }
  if (unit.editCount > 0) {
    const n = unit.fileFreq.size;
    return `Edited ${n} file${n !== 1 ? "s" : ""}`;
  }
  // First-bash-command fallback removed — it surfaced misleading "built: List plans"
  // strings on units that hadn't actually shipped anything. Caller (composeSessionSummary)
  // now uses responseText/assistantText as the tertiary signal for Q&A sessions.
  return null;
}

export function makeNode(
  unit: WorkUnit,
  model: string | null,
  status: NodeStatus,
  costUsd: number | null,
  inputTokens: number | null,
  outputTokens: number | null,
  cacheReadTokens: number | null,
  cacheWriteTokens: number | null,
): AgentNode {
  // Build per-model cost array from the accumulated fact data (JSON-serializable).
  const perModelCost: Array<{ modelTier: string | null; costUsd: number }> | null =
    unit.hasFactData && unit.perModelCostAccum.size > 0
      ? Array.from(unit.perModelCostAccum.entries())
          .map(([modelTier, usd]) => ({ modelTier, costUsd: usd }))
          .sort((a, b) => b.costUsd - a.costUsd)
      : null;
  const sortedTools = [...unit.toolAccum.entries()]
    .sort((a, b) => b[1].count - a[1].count);

  const toolCounts = sortedTools
    .slice(0, MAX_TOOL_COUNTS)
    .map(([tool, { count: n }]) => ({ tool, n }));

  const toolBreakdown: ToolBreakdownEntry[] = sortedTools
    .map(([tool, { count, durationMs }]) => ({ tool, count, durationMs }));

  // filesTouched: sort by frequency, take top 20
  const filesTouched = [...unit.fileFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([f]) => f);

  // Authoritative third-party override: when the engine classified this unit's
  // cost as 3P (owner_bucket from turn_cost_facts), trust that over the bare-name
  // kind. Keeps the DAG kind badge consistent with the cost pipeline even when a
  // third-party skill's bare name collides with a toolkit skill name (e.g.
  // "gstack:deploy" vs the toolkit's own "deploy"). The raw-name signal in
  // classifyKind already covers non-colliding third-party names without cost facts.
  const kind: NodeKind =
    unit.ownerBucket === "3P" && (unit.kind === "toolkit-skill" || unit.kind === "claude-skill")
      ? "third-party"
      : unit.kind;

  // Keep the owner badge consistent with the kind: a third-party unit must read
  // 3P, never TK/CC. Today the model-named cost spans (mis-classified TK by the
  // engine, A3) fold into the active unit and would otherwise stamp a 3rd-party
  // skill's owner badge as Toolkit. Kind is authoritative. (Full cost-owner fix
  // lands with A3/A4.)
  const ownerBucket: string | null =
    kind === "third-party" ? "3P" : unit.ownerBucket;

  return {
    id: `${unit.traceId}:${unit.unitIdx}`,
    kind,
    label: unit.label,
    slug: unit.slug,
    phase: inferPhase(unit.slug),
    order: unit.unitIdx + 1,
    startNs: unit.firstNs,
    model,
    modelTier: unit.modelTier,
    durationMs: unit.durationMs,
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    status,
    spanCount: unit.spanCount,
    toolErrorCount: unit.toolErrorCount,
    toolCounts,
    toolBreakdown,
    taskSubject: unit.taskSubject,
    userPromptText: unit.userPromptText,
    responseText: unit.responseText,
    assistantText: unit.assistantText,
    updates: dropOutcomeDuplicate(unit.updates, unit.responseText),
    conversation: dropOutcomeTurn(unit.conversation, unit.responseText),
    questions: unit.questions,
    filesTouched,
    outcomeSummary: deriveOutcomeSummary(unit),
    childAgents: unit.childAgents.slice().sort((a, b) => a.startNs - b.startNs),
    traceId: unit.traceId,
    // CAP Phase 5: owner attribution + per-model cost
    ownerBucket,
    perModelCost,
    // Hierarchy fields — filled in by post-pass; defaults to flat
    parentNodeId: null,
    childNodeIds: [],
    turnIdx: null,
  };
}
