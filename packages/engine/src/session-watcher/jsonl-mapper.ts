/**
 * Pure mapper — Claude Code session JSONL → OTLP `resourceSpans` body.
 *
 * Input: array of JSONL message objects (already parsed from one .jsonl file).
 * Output: OTLP body matching the shape `/v1/traces` accepts, so we can hand it
 * straight to `normalizeOtlpBody` + `persistNormalized` (in-process, no HTTP).
 *
 * Span shape:
 *   - One trace per JSONL sessionId.
 *   - One span per `assistant` turn (event_type="assistant_turn").
 *   - For each `tool_use` block inside an assistant turn: one child span keyed
 *     by tool_use.id, parent = the assistant turn span. event_type="tool_use".
 *   - `Skill` tool_use → `skill_name` set on that span (so /experiments compare
 *     counts it under slashCommands).
 *   - `Agent` tool_use → `agent_name` set on the Task span AND propagated to
 *     subagent turns/tool_uses (matched by parentUuid traversal). Closes the
 *     "Read by frontend agent" gap that toolkit needs state files for —
 *     subagent turns in the same JSONL inherit the parent Agent's subagent_type.
 *
 * Cost: derived from `message.usage` and the model's EXACT rate-card entry
 * (priceRequest in @arth/shared; registered local models = $0). An
 * unregistered or missing model is UNPRICED: no `cost.usd` attribute and
 * `cost.status = "unpriced"`, never a guessed tier price.
 *
 * Why pure: makes the mapper unit-testable without spinning up DB / FS / clock.
 */

import { priceRequest } from "@arth/shared";
import type { OtlpBody, OtlpKeyValue } from "../ingestion/otlp-normalize.js";

// ─── JSONL input shapes (only fields we read) ────────────────────────────────

interface JsonlEntryBase {
  type: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean | null;
}

interface AssistantMessageUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  speed?: string;
}

interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface TextBlock {
  type: "text";
  text: string;
}

type ContentBlock = ToolUseBlock | TextBlock | { type: string; [k: string]: unknown };

interface AssistantEntry extends JsonlEntryBase {
  type: "assistant";
  message: {
    id?: string;
    role: "assistant";
    model?: string;
    usage?: AssistantMessageUsage;
    content?: ContentBlock[];
    stop_reason?: string | null;
  };
}

interface UserEntry extends JsonlEntryBase {
  type: "user";
  message?: {
    // A real user prompt is a plain string; tool_result turns are an array.
    content?: string | Array<{ type: string; tool_use_id?: string; content?: unknown }>;
  };
}

export type JsonlEntry = AssistantEntry | UserEntry | JsonlEntryBase;

// ─── Output: minimal OTLP attribute helpers ──────────────────────────────────

function kvStr(key: string, value: string | null | undefined): OtlpKeyValue | null {
  if (value == null || value === "") return null;
  return { key, value: { stringValue: value } };
}

function kvInt(key: string, value: number | null | undefined): OtlpKeyValue | null {
  if (value == null || Number.isNaN(value)) return null;
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function kvDouble(key: string, value: number | null | undefined): OtlpKeyValue | null {
  if (value == null || Number.isNaN(value)) return null;
  return { key, value: { doubleValue: value } };
}

// ─── Cost helpers ────────────────────────────────────────────────────────────

/** How a turn's cost was derived. "unpriced" = no rate for this model; the turn carries no cost.usd. */
export type TurnCostStatus = "priced" | "local0" | "unpriced";

export interface TurnCost {
  /** USD, or null when unpriced (never a guess, never 0 for unknown). */
  usd: number | null;
  status: TurnCostStatus;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Price one assistant turn by its EXACT model id from the rate card
 * (packages/shared/src/model-rates.ts, cited to the official pricing page).
 * There is no tier fallback: an unregistered id is unpriced.
 */
export function computeTurnCost(model: string | null | undefined, usage: AssistantMessageUsage | undefined): TurnCost {
  if (!usage) return { usd: 0, status: "priced" }; // no usage record: unchanged ($0, no tokens billed)
  const split = usage.cache_creation;
  const hasSplit = isCount(split?.ephemeral_5m_input_tokens) && isCount(split?.ephemeral_1h_input_tokens);
  const p = priceRequest(model, {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheCreation: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite5m: hasSplit ? split!.ephemeral_5m_input_tokens! : null,
    cacheWrite1h: hasSplit ? split!.ephemeral_1h_input_tokens! : null,
    speed: usage.speed ?? null,
    cacheCreationMissing: usage.cache_creation_input_tokens === undefined,
    cacheReadMissing: usage.cache_read_input_tokens === undefined,
  });
  return { usd: p.usd, status: p.status };
}

// ─── Narrative text helpers (A5) ─────────────────────────────────────────────

/** Collapse whitespace + cap length for a human-readable teaser. */
function textTeaser(s: string | null | undefined, cap = 280): string | null {
  if (!s) return null;
  const t = s.replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.length > cap ? `${t.slice(0, cap)}…` : t;
}

/** Visible assistant text for a turn — joins `text` blocks, skips thinking/tool_use. */
function assistantTeaser(content: ContentBlock[] | undefined): string | null {
  if (!content) return null;
  const parts: string[] = [];
  for (const b of content) {
    if (b && (b as TextBlock).type === "text" && typeof (b as TextBlock).text === "string") {
      parts.push((b as TextBlock).text);
    }
  }
  return textTeaser(parts.join(" "));
}

// ─── Time helpers ────────────────────────────────────────────────────────────

function isoToNs(iso: string | undefined | null): bigint {
  if (!iso) return 0n;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 0n;
  return BigInt(ms) * 1_000_000n;
}

// ─── Trace + span ID derivation (deterministic) ─────────────────────────────
// Deterministic IDs ensure idempotency — re-processing the same JSONL prefix
// produces the same trace_id + span_id, and ON CONFLICT DO NOTHING prevents
// double-write. Format: hex characters from a stable string hash, padded to
// the OTLP wire spec (32 hex for trace_id, 16 for span_id).

function stableHexId(input: string, hexLen: number): string {
  // Simple FNV-1a 64-bit fold, repeated to reach hexLen. Deterministic, no deps.
  let h = 0xcbf29ce484222325n;
  for (const ch of input) {
    h ^= BigInt(ch.charCodeAt(0));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  // Expand by re-hashing with index suffixes until we have enough hex.
  let out = h.toString(16).padStart(16, "0");
  let i = 0;
  while (out.length < hexLen) {
    let h2 = h;
    for (const ch of `:${i}`) {
      h2 ^= BigInt(ch.charCodeAt(0));
      h2 = (h2 * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    out += h2.toString(16).padStart(16, "0");
    i += 1;
  }
  return out.slice(0, hexLen);
}

function traceIdFor(sessionId: string): string {
  return stableHexId(`cc-jsonl:trace:${sessionId}`, 32);
}

function turnSpanIdFor(sessionId: string, turnUuid: string): string {
  return stableHexId(`cc-jsonl:turn:${sessionId}:${turnUuid}`, 16);
}

function toolUseSpanIdFor(sessionId: string, toolUseId: string): string {
  return stableHexId(`cc-jsonl:tool:${sessionId}:${toolUseId}`, 16);
}

// ─── Subagent context propagation (via parentUuid traversal) ────────────────

interface SubagentCtx {
  agentName: string;     // subagent_type, e.g. "Explore", "sre"
  parentTaskSpanId: string;
}

/**
 * Build a uuid → subagent context map by walking the JSONL forward and
 * recording the active Agent tool_use whenever isSidechain=true on a downstream
 * entry that threads (via parentUuid) back to an Agent invocation.
 *
 * Approach: when we see an Agent tool_use, remember its uuid + subagent_type +
 * its span_id. Then for every later entry, if its parentUuid chain reaches an
 * Agent invocation, tag it with that agent's name. Building the map up-front
 * lets the main pass attribute every tool_use correctly in one walk.
 */
function buildSubagentMap(
  entries: JsonlEntry[],
  sessionId: string,
): Map<string, SubagentCtx> {
  // uuid → SubagentCtx for all entries that should be tagged with agent_name
  const ctxByUuid = new Map<string, SubagentCtx>();
  // uuid → parentUuid for fast lookups during traversal
  const parentOf = new Map<string, string | null>();
  // tool_use_id → SubagentCtx for Agent invocations (looked up when we see the
  // tool_result that completed the subagent — every entry whose parent chain
  // hits the tool_result chain is "inside" that subagent run)
  const agentInvocations = new Map<string, { agentName: string; spanId: string; parentUuid: string | null }>();

  for (const e of entries) {
    if (!e.uuid) continue;
    parentOf.set(e.uuid, e.parentUuid ?? null);

    if (e.type === "assistant") {
      const a = e as AssistantEntry;
      for (const block of a.message?.content ?? []) {
        if (block.type === "tool_use") {
          const t = block as ToolUseBlock;
          if (t.name === "Agent" || t.name === "Task") {
            const subagentType =
              (t.input?.subagent_type as string | undefined) ??
              (t.input?.subagentType as string | undefined) ??
              "unknown";
            agentInvocations.set(t.id, {
              agentName: subagentType,
              spanId: toolUseSpanIdFor(sessionId, t.id),
              parentUuid: e.uuid ?? null,
            });
          }
        }
      }
    }
  }

  // For each sidechain entry, walk parent chain to find an Agent invocation
  for (const e of entries) {
    if (!e.uuid || !e.isSidechain) continue;
    // Walk up parents until we find one whose parent chain hits an Agent invocation
    let cursor: string | null = e.parentUuid ?? null;
    let depth = 0;
    while (cursor && depth < 5000) {
      // Did this uuid produce an Agent invocation? We can't query Agent
      // invocations by uuid directly (they're keyed by tool_use.id), but the
      // first sidechain entry's parentUuid points at the assistant turn that
      // emitted the Agent tool_use. So we ask: does any agentInvocation have
      // parentUuid === cursor? That means: the Agent tool_use was emitted by
      // the turn at `cursor`.
      for (const [, inv] of agentInvocations) {
        if (inv.parentUuid === cursor) {
          ctxByUuid.set(e.uuid, { agentName: inv.agentName, parentTaskSpanId: inv.spanId });
          cursor = null;
          break;
        }
      }
      if (cursor === null) break;
      cursor = parentOf.get(cursor) ?? null;
      depth += 1;
    }
  }

  return ctxByUuid;
}

// ─── Project info + auto-experiment derivation from JSONL content ───────────
// Every CC entry has `cwd` and `gitBranch`. The first `user` entry's text gives
// us a prompt slug. Together they let us label sessions the user launched
// without sourcing .arth-otel.env — so the Hub shows a project name and the
// /experiments dropdown shows the session under a meaningful auto-tag.

function basenameOfPosix(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

function slugify(s: string, maxLen = 30): string {
  const cleaned = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "untitled";
  return cleaned.slice(0, maxLen).replace(/-+$/, "");
}

interface DerivedContext {
  projectCwd: string | null;
  projectName: string | null;
  gitBranch: string | null;
  firstPromptText: string | null;
  firstTimestamp: string | null;
}

function deriveContext(entries: JsonlEntry[]): DerivedContext {
  let cwd: string | null = null;
  let branch: string | null = null;
  let firstTs: string | null = null;
  let prompt: string | null = null;

  for (const e of entries) {
    if (!cwd && (e as { cwd?: string }).cwd) cwd = (e as { cwd?: string }).cwd ?? null;
    if (!branch && (e as { gitBranch?: string }).gitBranch) branch = (e as { gitBranch?: string }).gitBranch ?? null;
    if (!firstTs && e.timestamp) firstTs = e.timestamp;
    if (!prompt && e.type === "user") {
      const content = (e as UserEntry).message?.content;
      if (typeof content === "string") {
        prompt = content;
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === "string") {
            prompt = block;
            break;
          }
          // user messages from CC are typically just strings; tool_result
          // blocks aren't a "user prompt" we want to capture.
          if ((block as { type?: string }).type === "text" && (block as { text?: string }).text) {
            prompt = (block as { text?: string }).text ?? null;
            break;
          }
        }
      }
    }
    if (cwd && branch && firstTs && prompt) break;
  }

  return {
    projectCwd: cwd,
    projectName: cwd ? basenameOfPosix(cwd) : null,
    gitBranch: branch,
    firstPromptText: prompt,
    firstTimestamp: firstTs,
  };
}

/**
 * Build an auto-experiment tag from JSONL context so every session shows up in
 * /experiments dropdowns. Format: `auto-<mode>-<branch>-<prompt>-<unix>`.
 *
 * Mode is decided server-side by the watcher (see `detectToolkitMode` in
 * watcher.ts), not by the hook — the hook's `export OTEL_RESOURCE_ATTRIBUTES`
 * trick can't reach the parent claude process's already-initialized OTel SDK,
 * so server-side detection from the spans table is the only reliable signal.
 */
export type AutoExperimentMode = "baseline" | "toolkit";

export function buildAutoExperimentTag(
  ctx: DerivedContext,
  mode: AutoExperimentMode = "baseline",
): string | null {
  const branch = ctx.gitBranch ? slugify(ctx.gitBranch, 20) : "nobranch";
  const promptSlug = ctx.firstPromptText ? slugify(ctx.firstPromptText, 30) : "untitled";
  const unix = ctx.firstTimestamp
    ? Math.floor(Date.parse(ctx.firstTimestamp) / 1000)
    : Math.floor(Date.now() / 1000);
  if (Number.isNaN(unix)) return null;
  return `auto-${mode}-${branch}-${promptSlug}-${unix}`;
}

export { deriveContext };
export type { DerivedContext };

// ─── Main mapper ──────────────────────────────────────────────────────────────

export interface MapJsonlInput {
  entries: JsonlEntry[];
  /** OTLP resource attrs to attach (project.name, arth.experiment, etc.).
   *  These take precedence over JSONL-derived attrs — pass values from CC's
   *  metric attrs here so explicit OTEL_RESOURCE_ATTRIBUTES wins. */
  resourceAttrs?: Record<string, string>;
  /** Session ID override. If not provided, the mapper reads `sessionId` from
   *  the JSONL entries themselves (the canonical source). Subagent JSONLs
   *  have the PARENT session's sessionId in their JSON content — using the
   *  filename instead would create phantom "#agent-..." rows in the Hub. */
  sessionId?: string;
}

export interface MapJsonlOutput {
  body: OtlpBody;
  sessionId: string | null;
  spanCount: number;
  turnCount: number;
}

export function mapJsonlToOtlp(input: MapJsonlInput): MapJsonlOutput {
  const { entries } = input;

  // SessionId resolution order:
  //   1. caller override (explicit)
  //   2. any JSONL entry's sessionId field — this is the AUTHORITATIVE source.
  //      Subagent JSONLs (path: <project>/<parent-uuid>/subagents/agent-*.jsonl)
  //      carry the PARENT session's sessionId in their JSON content. Using the
  //      filename instead would create phantom "#agent-..." rows in the Hub.
  const sessionId =
    input.sessionId ??
    entries.find((e) => e.sessionId)?.sessionId ??
    null;

  if (!sessionId) {
    return { body: { resourceSpans: [] }, sessionId: null, spanCount: 0, turnCount: 0 };
  }

  // Derive project + git + first-prompt context from JSONL itself. This is the
  // fallback for sessions that were launched without sourcing .arth-otel.env
  // (so CC native metrics carry no project.name / arth.experiment). 645 of
  // ~660 sessions over the last 30 days fall into this bucket.
  const ctx = deriveContext(entries);

  // Merge precedence: caller-supplied resourceAttrs (from CC metrics) WIN over
  // JSONL-derived values when both exist. So an explicit OTEL_RESOURCE_ATTRIBUTES
  // tag the user set via `source .arth-otel.env && export ...` is always honored.
  const resourceAttrs: Record<string, string> = {
    ...(ctx.projectCwd ? { "project.cwd": ctx.projectCwd } : {}),
    ...(ctx.projectName ? { "project.name": ctx.projectName } : {}),
    ...(ctx.gitBranch ? { "git.branch": ctx.gitBranch } : {}),
    ...input.resourceAttrs,
  };
  // Auto-experiment: only set if the user didn't pass one through, and only if
  // they haven't opted out via ARTH_AUTO_EXPERIMENT_DISABLED. Mode is "baseline"
  // because the watcher only fires for sessions the toolkit didn't emit spans
  // for; a follow-up claude-agents PR can add a mirror "toolkit" tag on the
  // hook side.
  const autoDisabled = process.env.ARTH_AUTO_EXPERIMENT_DISABLED === "1";
  if (!resourceAttrs["arth.experiment"] && !autoDisabled) {
    const autoTag = buildAutoExperimentTag(ctx);
    if (autoTag) resourceAttrs["arth.experiment"] = autoTag;
  }

  const traceId = traceIdFor(sessionId);
  const subagentMap = buildSubagentMap(entries, sessionId);

  // Sort assistant turns chronologically so we can compute durations as
  // (next_turn_start - this_turn_start). Last turn duration falls back to 100ms.
  const turns = entries.filter((e) => e.type === "assistant") as AssistantEntry[];
  turns.sort((a, b) => Date.parse(a.timestamp ?? "") - Date.parse(b.timestamp ?? ""));

  const spans: Array<{
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes: OtlpKeyValue[];
    kind: 1;
    status: { code: 1 };
  }> = [];

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t.uuid) continue;

    const startNs = isoToNs(t.timestamp);
    const endNs =
      i + 1 < turns.length
        ? isoToNs(turns[i + 1].timestamp)
        : startNs + 100_000_000n; // last turn: 100ms placeholder

    const turnSpanId = turnSpanIdFor(sessionId, t.uuid);
    const usage = t.message?.usage;
    const cost = computeTurnCost(t.message?.model, usage);
    const subCtx = subagentMap.get(t.uuid);

    const turnAttrs: OtlpKeyValue[] = [
      { key: "event_type", value: { stringValue: "assistant_turn" } },
      { key: "session.id", value: { stringValue: sessionId } },
      kvStr("model", t.message?.model ?? null),
      kvInt("input_tokens", usage?.input_tokens),
      kvInt("output_tokens", usage?.output_tokens),
      kvInt("cache_creation_input_tokens", usage?.cache_creation_input_tokens),
      kvInt("cache_read_input_tokens", usage?.cache_read_input_tokens),
      kvDouble("cost.usd", cost.usd),
      kvStr("cost.status", cost.status === "priced" ? null : cost.status),
      kvStr("cwd", t.cwd ?? null),
      kvStr("git_branch", t.gitBranch ?? null),
      kvStr("agent_name", subCtx?.agentName ?? null),
      kvStr("stop_reason", t.message?.stop_reason ?? null),
      // A5: the assistant's visible text → narrative "Progress / Outcome" for
      // hook-less sessions (the OTEL toolkit hook is what emits this elsewhere).
      kvStr("assistant.message_teaser", assistantTeaser(t.message?.content)),
    ].filter((x): x is OtlpKeyValue => x !== null);

    spans.push({
      traceId,
      spanId: turnSpanId,
      parentSpanId: subCtx?.parentTaskSpanId,
      // A1-source: name the turn span "assistant.message" (a lifecycle name), NOT
      // the model. Naming it after the model leaked the model into spans.skill_name
      // (via classify-owner) and rendered a bogus "Ran the /claude-opus-4-8 skill"
      // unit. Model stays available in the `model` attribute above.
      name: "assistant.message",
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: turnAttrs,
      kind: 1,
      status: { code: 1 },
    });

    // Emit child spans for tool_use blocks in this turn
    for (const block of t.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      const tu = block as ToolUseBlock;
      const childSpanId = toolUseSpanIdFor(sessionId, tu.id);
      const childAttrs: OtlpKeyValue[] = [
        { key: "event_type", value: { stringValue: "tool_use" } },
        { key: "tool.name", value: { stringValue: tu.name } },
        { key: "session.id", value: { stringValue: sessionId } },
      ];
      // Skill tool_use → set skill_name attr (compare route reads this column
      // for slashCommands aggregation; the normalizer maps attrs.skill_name to
      // the spans.skill_name column)
      if (tu.name === "Skill" && typeof tu.input?.skill === "string") {
        childAttrs.push({ key: "skill_name", value: { stringValue: tu.input.skill } });
      }
      // Agent (subagent) tool_use → set agent_name. Subagent's own turns +
      // tool_uses are tagged via the subagentMap traversal above.
      if ((tu.name === "Agent" || tu.name === "Task") && typeof tu.input?.subagent_type === "string") {
        childAttrs.push({ key: "agent_name", value: { stringValue: tu.input.subagent_type } });
      }
      // Inherit agent_name from subagent context (so tool_uses inside a
      // subagent's session get attributed back to the agent name).
      if (subCtx) {
        childAttrs.push({ key: "agent_name", value: { stringValue: subCtx.agentName } });
      }
      // Inline a compact input summary (first 200 chars) for debuggability.
      const inputStr = JSON.stringify(tu.input ?? {}).slice(0, 200);
      childAttrs.push({ key: "tool.input_preview", value: { stringValue: inputStr } });

      spans.push({
        traceId,
        spanId: childSpanId,
        parentSpanId: turnSpanId,
        name: tu.name,
        startTimeUnixNano: startNs.toString(),
        endTimeUnixNano: endNs.toString(),
        attributes: childAttrs,
        kind: 1,
        status: { code: 1 },
      });
    }
  }

  // A5: user prompt spans — only string content is a real prompt (array content
  // is a tool_result, not a prompt). Gives hook-less sessions their "Ask"
  // narrative. "user.prompt" is a lifecycle name → folds into the active unit.
  for (const e of entries) {
    if (e.type !== "user") continue;
    const content = (e as UserEntry).message?.content;
    if (typeof content !== "string") continue;
    const promptText = textTeaser(content);
    if (!promptText || !e.uuid || !e.timestamp) continue;
    const startNs = isoToNs(e.timestamp);
    spans.push({
      traceId,
      spanId: stableHexId(`cc-jsonl:userprompt:${sessionId}:${e.uuid}`, 16),
      name: "user.prompt",
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: (startNs + 1_000_000n).toString(),
      attributes: [
        { key: "event_type", value: { stringValue: "user_prompt" } },
        { key: "session.id", value: { stringValue: sessionId } },
        { key: "user.prompt_teaser", value: { stringValue: promptText } },
      ],
      kind: 1,
      status: { code: 1 },
    });
  }

  // Resource attrs — service.name forced to mark these as synthesized.
  const resAttrs: OtlpKeyValue[] = [
    { key: "service.name", value: { stringValue: "claude-code-jsonl-synth" } },
    { key: "session.id", value: { stringValue: sessionId } },
  ];
  for (const [k, v] of Object.entries(resourceAttrs)) {
    resAttrs.push({ key: k, value: { stringValue: v } });
  }

  const body: OtlpBody = {
    resourceSpans: [
      {
        resource: { attributes: resAttrs },
        scopeSpans: [{ spans }],
      },
    ],
  };

  return {
    body,
    sessionId,
    spanCount: spans.length,
    turnCount: turns.length,
  };
}
