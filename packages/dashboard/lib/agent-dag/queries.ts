import "server-only";

import { eq, asc, sql } from "drizzle-orm";
import { sessionSegments, spans, traces, turnCostFacts } from "../traces-schema";
import { getDb } from "../db";
import { extractSessionTitle } from "../session-title";
import { parseTraceIdsCsv } from "../trace-ids";
import type { SessionAgentDag, AgentNode, AgentEdge } from "./types";
import { computeInsights } from "./insights";
import {
  normalizeModel,
  ownerBucketForKind,
  effectiveSkillName,
  classifyKind,
  unitKey,
  isLifecycleSpan,
  buildPhaseSummary,
  proportionInt,
  truncateWords,
  pushConversationTurn,
  parseInputSummary,
  FILE_TOOL_NAMES,
  extractFilePath,
  bestTier,
  nodeStatusFromOutcome,
  makeNode,
  inputField,
  isWatcherAgentDispatch,
  watcherSkillMarker,
  WATCHER_SYNTH_TOOL,
  type WorkUnit,
} from "./node-helpers";
import { canonicalSkillName } from "@arth/shared";
import { repricedFactCostSql } from "../reprice-facts";

export async function getSessionAgentDag(sessionId: string): Promise<SessionAgentDag> {
  const db = getDb();

  // 1. Collect traceIds via session_segments, fallback to traces.session_id
  const segments = await db
    .select({ traceIdsCsv: sessionSegments.traceIdsCsv })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId))
    .orderBy(asc(sessionSegments.segmentIdx));

  let traceIds: string[] = [];
  for (const seg of segments) {
    for (const id of parseTraceIdsCsv(seg.traceIdsCsv)) {
      if (!traceIds.includes(id)) traceIds.push(id);
    }
  }

  if (traceIds.length === 0) {
    const fallback = await db
      .select({ traceId: traces.traceId })
      .from(traces)
      .where(eq(traces.sessionId, sessionId))
      .orderBy(asc(traces.startedAt));
    traceIds = fallback.map((r: { traceId: string }) => r.traceId);
  }

  const emptyDag = async (): Promise<SessionAgentDag> => {
    const title = (await extractSessionTitle(sessionId)) ?? `Session · #${sessionId.slice(0, 8)}`;
    return {
      sessionId, title, status: "completed", totalDurationMs: 0,
      totalCostUsd: null, totalInputTokens: null, totalOutputTokens: null,
      totalCacheReadTokens: null, totalCacheWriteTokens: null,
      dominantModel: null,
      phases: {
        plan: { status: "pending", agentCount: 0 },
        build: { status: "pending", agentCount: 0 },
        test: { status: "pending", agentCount: 0 },
        review: { status: "pending", agentCount: 0 },
      },
      nodes: [], edges: [], insights: [],
    };
  };

  if (traceIds.length === 0) return emptyDag();

  const traceIdSql = sql.join(traceIds.map((id: string) => sql`${id}`), sql`, `);

  // 2. Load trace rows — now includes token fields
  type TraceRow = {
    traceId: string;
    model: string | null;
    outcome: string | null;
    costUsd: number | null;
    costSource: string | null;
    inputTokens: bigint | null;
    outputTokens: bigint | null;
    cacheReadTokens: bigint | null;
    cacheWriteTokens: bigint | null;
    spanCount: number | null;
    startedAt: Date | null;
    endedAt: Date | null;
    lastSpanAt: Date | null;
    tool: string | null;
  };

  const traceRows: TraceRow[] = await db
    .select({
      traceId: traces.traceId,
      tool: traces.tool,
      model: traces.model,
      outcome: traces.outcome,
      costUsd: traces.costUsd,
      costSource: traces.costSource,
      inputTokens: traces.inputTokens,
      outputTokens: traces.outputTokens,
      cacheReadTokens: traces.cacheReadTokens,
      cacheWriteTokens: traces.cacheWriteTokens,
      spanCount: traces.spanCount,
      startedAt: traces.startedAt,
      endedAt: traces.endedAt,
      lastSpanAt: traces.lastSpanAt,
    })
    .from(traces)
    .where(sql`${traces.traceId} IN (${traceIdSql})`)
    .orderBy(asc(traces.startedAt)) as TraceRow[];

  if (traceRows.length === 0) return emptyDag();

  const traceMap = new Map<string, TraceRow>();
  for (const r of traceRows) traceMap.set(r.traceId, r);

  const traceOrder = traceRows.map((r) => r.traceId);

  // 3. Load all spans
  //
  // NOTE: parent_span_id is NULL on all spans in the current dataset — upstream gap
  // in the claude-agents OTEL hook. True DAG edges require parent_span_id to flow
  // through from the emitter. Sequential ordering by trace.started_at + span.seq is
  // used as a v1 approximation until that fix lands.
  // Tracked upstream in the toolkit (parent_span_id propagation in the OTEL hook).
  type SpanData = {
    spanId: string;
    traceId: string;
    seq: number;
    spanName: string;
    skillName: string | null;
    agentName: string | null;
    // Raw (namespace-preserving) names from span attributes — skillName/agentName
    // columns are canonicalised to bare, which strips the namespace third-party
    // detection needs (e.g. "gstack:foo" → "foo"). These keep the original.
    rawSkillName: string | null;
    rawAgentName: string | null;
    taskSubject: string | null;
    agentCostTier: string | null;
    toolName: string | null;
    inputSummary: string | null;
    outputSummary: string | null;
    durationMs: number | null;
    startNs: bigint | null;
    hasError: boolean;
    userPromptText: string | null;
    responseText: string | null;
    assistantText: string | null;
    // CAP Phase 5: from turn_cost_facts LEFT JOIN (null when no fact row for this span)
    factOwnerBucket: string | null;
    factModelTier: string | null;
    factCostUsd: number | null;
  };

  // 3a. Load turn_cost_facts keyed by span_id for this session's traces.
  //     ghost-span guard (isLifecycleSpan/ALWAYS_LIFECYCLE) runs in the span walk BELOW
  //     BEFORE fact data is applied — DA#6 preserved: the fact join does not alter
  //     which spans are classified as lifecycle; we simply carry fact columns alongside.
  const factMap = new Map<string, { ownerBucket: string | null; modelTier: string | null; costUsd: number | null }>();
  {
    const factRows = await db
      .select({
        spanId: turnCostFacts.spanId,
        ownerBucket: turnCostFacts.ownerBucket,
        modelTier: turnCostFacts.modelTier,
        // Re-priced on read by exact model id (reprice-facts.ts); NULL = unpriced model.
        costUsd: sql<number | null>`${repricedFactCostSql()}`,
      })
      .from(turnCostFacts)
      .where(sql`${turnCostFacts.traceId} IN (${traceIdSql})`);

    for (const r of factRows) {
      factMap.set(r.spanId, { ownerBucket: r.ownerBucket, modelTier: r.modelTier, costUsd: r.costUsd });
    }
  }

  const allSpans: SpanData[] = (await db
    .select({
      spanId: spans.spanId,
      traceId: spans.traceId,
      seq: spans.seq,
      spanName: spans.name,
      skillName: spans.skillName,
      agentName: spans.agentName,
      rawSkillName: sql<string | null>`${spans.attributes}->>'skill.name'`,
      rawAgentName: sql<string | null>`${spans.attributes}->>'agent.name'`,
      taskSubject: spans.taskSubject,
      agentCostTier: spans.agentCostTier,
      toolName: sql<string | null>`${spans.attributes}->>'tool.name'`,
      // Watcher spans store the (truncated) input as tool.input_preview.
      inputSummary: sql<string | null>`COALESCE(${spans.attributes}->>'tool.input_summary', ${spans.attributes}->>'tool.input_preview')`,
      outputSummary: sql<string | null>`${spans.attributes}->>'tool.output_summary'`,
      durationMs: spans.durationMs,
      startNs: spans.startNs,
      hasError: sql<boolean>`(${spans.attributes}->>'_status_code' = 'ERROR')`,
      userPromptText: sql<string | null>`COALESCE(${spans.attributes}->>'user.prompt_full', ${spans.attributes}->>'user.prompt_teaser', ${spans.attributes}->>'user.answer_full', ${spans.attributes}->>'user.answer')`,
      // Prefer the full response over the 120-char teaser so the Outcome isn't truncated mid-word.
      responseText: sql<string | null>`COALESCE(${spans.attributes}->>'output.response', ${spans.attributes}->>'output.teaser')`,
      assistantText: sql<string | null>`COALESCE(${spans.attributes}->>'assistant.message_teaser', ${spans.attributes}->>'assistant.message_full')`,
    })
    .from(spans)
    .where(sql`${spans.traceId} IN (${traceIdSql})`)
    .orderBy(
      sql`array_position(ARRAY[${sql.join(traceOrder.map((id) => sql`${id}`), sql`, `)}]::text[], ${spans.traceId})`,
      asc(spans.seq),
    )).map((s) => {
      const fact = factMap.get(s.spanId) ?? null;
      return {
        ...s,
        factOwnerBucket: fact?.ownerBucket ?? null,
        factModelTier: fact?.modelTier ?? null,
        factCostUsd: fact?.costUsd ?? null,
      };
    }) as SpanData[];

  // 3b. Watcher traces: the watcher inserts one transcript FILE at a time (subagent
  // files often before the main file), so seq is file order, not time order. Walk
  // them by start time (seq breaks ties: a turn before its own tool spans).
  const watcherTraces = new Set(traceRows.filter((r) => r.tool === WATCHER_SYNTH_TOOL).map((r) => r.traceId));
  if (watcherTraces.size > 0) {
    const traceIdx = new Map(traceOrder.map((id, i) => [id, i]));
    allSpans.sort((a, b) => {
      const t = (traceIdx.get(a.traceId) ?? 0) - (traceIdx.get(b.traceId) ?? 0);
      if (t !== 0 || !watcherTraces.has(a.traceId)) return t || a.seq - b.seq;
      const d = Number(a.startNs ?? 0) - Number(b.startNs ?? 0);
      return d !== 0 ? d : a.seq - b.seq;
    });
  }

  // 4. Walk spans to emit work units on identity transition
  const workUnits: WorkUnit[] = [];
  let current: WorkUnit | null = null;
  let globalUnitIdx = 0;
  // Active skill of a watcher trace (raw namespaced name), see node-helpers.
  let watcherSkill: string | null = null;

  for (const rawSpan of allSpans) {
    // Watcher spans: derive the identity the hook would have stamped (#296).
    let span = rawSpan;
    if (watcherTraces.has(rawSpan.traceId)) {
      const marker = watcherSkillMarker(rawSpan);
      if (marker) watcherSkill = marker;
      if (isWatcherAgentDispatch(rawSpan)) {
        // Claude Code's `Agent` tool is the hook's `Task`: same agent unit + child invocation.
        span = { ...rawSpan, toolName: "Task", agentName: rawSpan.agentName ?? inputField(rawSpan.inputSummary, "subagent_type") };
      } else if (!rawSpan.skillName && !rawSpan.agentName && watcherSkill) {
        span = { ...rawSpan, skillName: canonicalSkillName(watcherSkill), rawSkillName: watcherSkill };
      }
    }
    const lifecycle = isLifecycleSpan(span.spanName, span.skillName, span.durationMs);

    const key = lifecycle && current
      ? current.key
      : unitKey(span.skillName, span.agentName, span.toolName);

    // Lifecycle spans never fragment a unit, even across trace boundaries.
    // Without this, a single orphan session.end on a new trace creates a "ghost" unit.
    const crossTraceBoundary = current && current.traceId !== span.traceId && !lifecycle;
    const identityChange = current && !lifecycle && current.key !== key;

    if (!current || crossTraceBoundary || identityChange) {
      if (current) workUnits.push(current);
      const newKey = unitKey(span.skillName, span.agentName, span.toolName);
      const effectiveSkill = effectiveSkillName(span.skillName, span.agentName);
      const newSlug = effectiveSkill
        ?? (span.agentName ?? "naked");
      const newLabel = newSlug === "naked" ? "Conversation" : newSlug.charAt(0).toUpperCase() + newSlug.slice(1);
      const newKind = classifyKind(span.skillName, span.agentName, span.toolName, span.rawSkillName, span.rawAgentName);
      current = {
        traceId: span.traceId,
        kind: newKind,
        slug: newSlug,
        label: newLabel,
        key: newKey,
        durationMs: 0,
        spanCount: 0,
        toolErrorCount: 0,
        toolAccum: new Map(),
        unitIdx: globalUnitIdx++,
        firstNs: Number(span.startNs ?? 0),
        taskSubject: null,
        userPromptText: null,
        responseText: null,
        assistantText: null,
        fileFreq: new Map(),
        bashCommands: [],
        hasCommit: false,
        commitMsg: null,
        editCount: 0,
        modelTier: null,
        childAgents: [],
        updates: [],
        conversation: [],
        questions: [],
        sendMessages: [],
        agentLastNs: new Map(),
        agentDispatches: [],
        agentOutputs: new Map(),
        ownerBucket: null,
        perModelCostAccum: new Map(),
        hasFactData: false,
      };
    }

    current.spanCount++;
    if (span.durationMs && span.durationMs > 0) current.durationMs += span.durationMs;
    if (span.hasError) current.toolErrorCount++;

    // taskSubject — first non-null in the unit
    if (!current.taskSubject && span.taskSubject) {
      current.taskSubject = truncateWords(span.taskSubject, 100);
    }

    // user prompt / answer text — first non-null in unit
    // Capture the user.prompt as the unit's "ask" only if it arrives BEFORE any tool spans
    // in this unit. Mid-stream prompts (e.g. user types a question after a brief skill ran)
    // are still absorbed into the unit (preserving identity) but do NOT overwrite the ask —
    // they semantically belong to whatever comes next.
    if (!current.userPromptText && span.userPromptText && current.toolAccum.size === 0) {
      current.userPromptText = truncateWords(span.userPromptText, 200);
    }
    // …and record EVERY user turn (incl. mid-skill naked prompts) into the
    // conversation thread, in order, so "what you said" isn't just the first ask.
    // Higher cap (don't cut off) — the UI furls long bubbles.
    if (span.userPromptText) {
      pushConversationTurn(current.conversation, "you", truncateWords(span.userPromptText, 2000));
    }
    // session response — last non-null wins (final outcome). Keep the full final
    // response (2000-char safety cap ≈ the source output.response length, not 200)
    // so the Outcome card isn't cut off mid-thought; the UI furls it (clamp +
    // "Show more") to stay scannable.
    if (span.responseText) {
      current.responseText = truncateWords(span.responseText, 2000);
    }
    // assistant.message — keep latest as fallback summary
    if (span.assistantText) {
      current.assistantText = truncateWords(span.assistantText, 200);
      // …and accumulate the SEQUENCE of progress updates (Claude's own narration).
      // Dedup consecutive repeats (teaser re-emitted on retries). Keep a ROLLING
      // window of the LATEST updates (not the first N) so a long / live session's
      // Progress shows the recent arc + resolution instead of freezing at the early
      // steps. Sessions with ≤60 updates show everything start→finish.
      const u = truncateWords(span.assistantText, 140);
      if (u && current.updates[current.updates.length - 1] !== u) {
        current.updates.push(u);
        if (current.updates.length > 60) current.updates.shift();
      }
      // Claude's turn in the conversation thread — higher cap than `updates` (the
      // UI furls long bubbles instead of cutting off mid-thought).
      pushConversationTurn(current.conversation, "claude", truncateWords(span.assistantText, 2000));
    }

    // modelTier — prefer turn_cost_facts.model_tier (per-turn actual) with agentCostTier as fallback.
    // DA#6: ghost-span guard (isLifecycleSpan / ALWAYS_LIFECYCLE) already ran above — lifecycle spans
    // inherit current.key and never create new WorkUnits, so fact data on lifecycle spans is
    // accumulated into the surrounding real work unit, which is correct behaviour (the lifecycle
    // span's fact row, if any, belongs to the same primitive context).
    const factTier = span.factModelTier;
    current.modelTier = factTier
      ? bestTier(current.modelTier, factTier)
      : bestTier(current.modelTier, span.agentCostTier);

    // Accumulate per-model cost from turn_cost_facts (fact-table grain = span).
    if (span.factCostUsd != null) {
      current.hasFactData = true;
      const tierKey = span.factModelTier ?? null;
      current.perModelCostAccum.set(
        tierKey,
        (current.perModelCostAccum.get(tierKey) ?? 0) + span.factCostUsd,
      );
    }
    // Owner bucket — first non-null fact bucket wins (most spans in a unit share one owner).
    if (!current.ownerBucket && span.factOwnerBucket) {
      current.ownerBucket = span.factOwnerBucket;
    }

    // tool accumulation + enrichment
    if (span.toolName && span.toolName !== "Task") {
      const existing = current.toolAccum.get(span.toolName);
      if (existing) {
        existing.count++;
        existing.durationMs += span.durationMs ?? 0;
      } else {
        current.toolAccum.set(span.toolName, { count: 1, durationMs: span.durationMs ?? 0 });
      }

      const parsed = parseInputSummary(span.inputSummary);
      if (parsed) {
        if (FILE_TOOL_NAMES.has(span.toolName)) {
          const fp = extractFilePath(parsed);
          if (fp) current.fileFreq.set(fp, (current.fileFreq.get(fp) ?? 0) + 1);
          if (span.toolName === "Edit" || span.toolName === "Write" || span.toolName === "MultiEdit") {
            current.editCount++;
          }
        } else if (span.toolName === "Bash") {
          const cmd = typeof parsed["command"] === "string" ? parsed["command"] : "";
          const desc = typeof parsed["description"] === "string" ? parsed["description"] : null;
          if (cmd.includes("git commit")) {
            current.hasCommit = true;
            // Extract -m "..." commit message
            const mMatch = cmd.match(/-m\s+"([^"]+)"/);
            if (mMatch) current.commitMsg = mMatch[1];
          }
          if (cmd) current.bashCommands.push({ command: cmd, description: desc });
        }
      }
      // SendMessage: team-orchestration message → capture recipient + one-line summary.
      // Extract via regex, NOT parseInputSummary: the input_summary is frequently
      // truncated mid-`message` (invalid JSON), but `to`/`summary` come first and parse fine.
      if (span.toolName === "SendMessage" && span.inputSummary) {
        const toM = span.inputSummary.match(/"to"\s*:\s*"([^"]+)"/);
        const sumM = span.inputSummary.match(/"summary"\s*:\s*"([^"]+)"/);
        if (toM && sumM) current.sendMessages.push({ to: toM[1], summary: sumM[1] });
      }
      // AskUserQuestion: the questions Claude weighed with the user — the most
      // meaningful "how it navigated" signal (human-readable, not a tool count).
      // Extract each question via regex (input_summary often truncates mid-JSON).
      // Dedup: 3 spans per ask (pre_use/use/permission.request) repeat the text.
      if (span.toolName === "AskUserQuestion" && span.inputSummary) {
        const qRe = /"question"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
        let qm: RegExpExecArray | null;
        while ((qm = qRe.exec(span.inputSummary)) !== null) {
          const q = qm[1].replace(/\\"/g, '"').replace(/\\n/g, " ").trim();
          if (q && !current.questions.includes(q)) current.questions.push(q);
        }
      }
      // Agent tool dispatch — the task `description` is what the sub-agent was asked.
      // The dispatch (PreToolUse) fires at the same instant as agent.start → matchable
      // by timestamp. The result status comes on PostToolUse. Regex (input may truncate).
      if (span.toolName === "Agent" && span.inputSummary) {
        const dm = span.inputSummary.match(/"description"\s*:\s*"([^"]+)"/);
        if (dm) {
          if (span.spanName === "tool.pre_use") {
            current.agentDispatches.push({ startNs: Number(span.startNs ?? 0), description: dm[1] });
          } else if (span.spanName === "tool.use" && span.outputSummary) {
            const sm = span.outputSummary.match(/"status"\s*:\s*"([^"]+)"/);
            current.agentOutputs.set(dm[1], sm ? sm[1] : "");
          }
        }
      }
    } else if (span.toolName === "Task") {
      // Child agent invocation — build a rich ChildAgentInvocation.
      // NOTE: subagent's internal tool usage / files touched / sub-tasks are not available —
      // they live in a child trace tree not linked via parent_span_id.
      // (Needs parent_span_id propagation in the toolkit OTEL hook.)
      // inputField: parses the JSON, or regex-reads a truncated watcher preview.
      const subtype = inputField(span.inputSummary, "subagent_type") ?? inputField(span.inputSummary, "agent_type");
      if (subtype) {
        const promptText = inputField(span.inputSummary, "prompt");
        const prompt = promptText !== null ? truncateWords(promptText, 200) : null;
        const description = inputField(span.inputSummary, "description");

        // output_summary may be a JSON object with a "summary" key, or a plain string
        let outcome: string | null = null;
        if (span.outputSummary) {
          const outParsed = parseInputSummary(span.outputSummary);
          if (outParsed && typeof outParsed["summary"] === "string") {
            outcome = truncateWords(outParsed["summary"], 200);
          } else {
            outcome = truncateWords(span.outputSummary, 200);
          }
        }

        current.childAgents.push({
          subagentType: subtype,
          prompt,
          description,
          durationMs: span.durationMs ?? 0,
          outcome,
          startNs: Number(span.startNs ?? 0),
        });
      }
    }

    // Sub-agent dispatched via an agent.start (SubagentStart) event — surface it as a
    // child agent node under the current skill so DAG + Story show the fan-out
    // (e.g. /planning ▸ explore-light, product-manager, architect, general-purpose).
    // Sub-agents arriving this way carry skill_name = the parent skill (so they fold
    // into the skill unit above) and have no linked Task tool span. Deduped by agent
    // type: a long-running sub-agent re-emits agent.start, and we want one node per
    // distinct sub-agent, not one per heartbeat.
    if (span.spanName === "agent.start" && span.agentName && current) {
      const subtype = span.agentName;
      // Track last activity per agent so duration = first → last start (kills "instant").
      current.agentLastNs.set(subtype, Number(span.startNs ?? 0));
      if (!current.childAgents.some((c) => c.subagentType === subtype)) {
        current.childAgents.push({
          subagentType: subtype,
          prompt: null,
          description: null,
          durationMs: span.durationMs ?? 0,
          outcome: null,
          startNs: Number(span.startNs ?? 0),
        });
      }
    }
  }
  if (current) workUnits.push(current);

  // 5-enrich. Populate child agents from team-orchestration spans (SendMessage / agent.start
  // timing). Fixes the "instant / No output recorded" sub-agent cards: real duration from the
  // agent's active window, and the one-line summaries of every message addressed to it.
  for (const u of workUnits) {
    const usedDispatch = new Set<number>();  // each Agent dispatch binds to one child
    for (const ca of u.childAgents) {
      const last = u.agentLastNs.get(ca.subagentType);
      if (last && ca.startNs && last > ca.startNs) {
        ca.durationMs = Math.round((last - ca.startNs) / 1_000_000);
      }
      // Dedup: each SendMessage emits both a PreToolUse and PostToolUse span with the
      // same summary, so collect-then-unique to avoid showing every line twice.
      const inbound = [...new Set(
        u.sendMessages.filter((m) => m.to === ca.subagentType).map((m) => m.summary),
      )];
      if (inbound.length > 0) {
        ca.messages = inbound.slice(0, 8);
      }
      // Match Agent-tool-dispatched sub-agents (explore-light, general-purpose…) to
      // their task description by timestamp — the dispatch fires at the same instant
      // as agent.start. Gives them their real ask + status instead of "separate trace".
      if (!ca.description && !ca.prompt) {
        let bestIdx = -1;
        let bestDiff = Infinity;
        u.agentDispatches.forEach((d, idx) => {
          if (usedDispatch.has(idx)) return;          // a dispatch maps to exactly one child
          const diff = Math.abs(d.startNs - ca.startNs);
          if (diff < bestDiff) { bestDiff = diff; bestIdx = idx; }
        });
        if (bestIdx >= 0 && bestDiff < 3_000_000_000) {
          usedDispatch.add(bestIdx);
          const best = u.agentDispatches[bestIdx];
          ca.description = best.description;
          const status = u.agentOutputs.get(best.description);
          if (!ca.outcome && status) {
            ca.outcome = status === "completed" ? "Completed."
              : status === "teammate_spawned" ? "Spawned as a teammate."
              : status;
          }
        }
      }
    }
  }

  // 5-post. Hierarchy post-pass: merge same-slug skill units split by interleaving agents.
  //
  // Walk workUnits in order. Track openParentIdx (the index of the currently-open skill unit).
  // Rules:
  //   toolkit-skill or claude-skill:
  //     If openParentIdx exists AND same slug → merge into open parent. Mark this unit merged.
  //     Otherwise → set openParentIdx = i (new parent).
  //   agent: if openParentIdx !== null → mark as child of openParentIdx. Else standalone.
  //   naked: close any open parent (openParentIdx = null).
  //
  // Safety: only merge if the returning skill unit immediately follows child(ren) of the
  // open parent — preventing two genuinely separate invocations from collapsing.

  const merged = new Set<number>();
  // parentIdx → ordered list of child indices
  const parentChildMap = new Map<number, number[]>();
  let openParentIdx: number | null = null;

  for (let i = 0; i < workUnits.length; i++) {
    const u = workUnits[i];

    if (u.kind === "toolkit-skill" || u.kind === "claude-skill" || u.kind === "third-party") {
      // Merge guard: only collapse if this is a RETURN to the open parent after dispatching
      // at least one child. Two genuinely separate same-slug invocations (no agent between
      // them) must remain distinct top-level parents.
      const openHasChildren =
        openParentIdx !== null && (parentChildMap.get(openParentIdx)?.length ?? 0) > 0;

      if (
        openParentIdx !== null &&
        workUnits[openParentIdx].slug === u.slug &&
        openHasChildren
      ) {
        // Returning to the same skill after a child dispatch — merge into open parent.
        const parent = workUnits[openParentIdx];
        parent.durationMs += u.durationMs;
        parent.spanCount += u.spanCount;
        parent.toolErrorCount += u.toolErrorCount;
        // Merge toolAccum maps
        for (const [tool, vals] of u.toolAccum) {
          const ex = parent.toolAccum.get(tool);
          if (ex) {
            ex.count += vals.count;
            ex.durationMs += vals.durationMs;
          } else {
            parent.toolAccum.set(tool, { ...vals });
          }
        }
        // Merge fileFreq maps
        for (const [fp, cnt] of u.fileFreq) {
          parent.fileFreq.set(fp, (parent.fileFreq.get(fp) ?? 0) + cnt);
        }
        // Concat bash commands and childAgents
        parent.bashCommands.push(...u.bashCommands);
        parent.childAgents.push(...u.childAgents);
        for (const q of u.questions) if (!parent.questions.includes(q)) parent.questions.push(q);
        // Append the child segment's conversation turns (they happened after the
        // parent's, when Claude returned from the sub-agent) so the thread is whole.
        for (const turn of u.conversation) pushConversationTurn(parent.conversation, turn.speaker, turn.text);
        // OR hasCommit
        if (u.hasCommit) {
          parent.hasCommit = true;
          if (!parent.commitMsg && u.commitMsg) parent.commitMsg = u.commitMsg;
        }
        // Keep first userPromptText, latest responseText/assistantText
        if (!parent.userPromptText && u.userPromptText) parent.userPromptText = u.userPromptText;
        if (u.responseText) parent.responseText = u.responseText;
        if (u.assistantText) parent.assistantText = u.assistantText;
        // Sum editCount
        parent.editCount += u.editCount;
        // Best modelTier
        parent.modelTier = bestTier(parent.modelTier, u.modelTier);
        // Merge per-model cost accumulators
        for (const [tierKey, usdSum] of u.perModelCostAccum) {
          parent.perModelCostAccum.set(
            tierKey,
            (parent.perModelCostAccum.get(tierKey) ?? 0) + usdSum,
          );
        }
        if (u.hasFactData) parent.hasFactData = true;
        // Owner bucket — keep first non-null
        if (!parent.ownerBucket && u.ownerBucket) parent.ownerBucket = u.ownerBucket;
        // Mark unit as merged (suppressed)
        merged.add(i);
        // openParentIdx stays the same — more children may follow
      } else {
        // New parent skill
        openParentIdx = i;
      }
    } else if (u.kind === "agent") {
      if (openParentIdx !== null) {
        // This agent is a child of the open parent
        const children = parentChildMap.get(openParentIdx) ?? [];
        children.push(i);
        parentChildMap.set(openParentIdx, children);
      }
      // openParentIdx stays open — agent runs within the skill
    } else {
      // naked span — close the open parent
      openParentIdx = null;
    }
  }

  // Build aliveUnits (non-merged)
  const aliveUnits = workUnits.filter((_, i) => !merged.has(i));

  // 6. Per-trace weight denominators — rebuilt from aliveUnits after merge
  const traceDurationTotals = new Map<string, number>();
  const traceUnitCounts = new Map<string, number>();
  for (const unit of aliveUnits) {
    traceDurationTotals.set(unit.traceId, (traceDurationTotals.get(unit.traceId) ?? 0) + unit.durationMs);
    traceUnitCounts.set(unit.traceId, (traceUnitCounts.get(unit.traceId) ?? 0) + 1);
  }

  // 7. Build nodes with proportional token + cost allocation
  const nodes: AgentNode[] = [];
  let totalCostUsd: number | null = null;
  let totalInputTokens: number | null = null;
  let totalOutputTokens: number | null = null;
  let totalCacheReadTokens: number | null = null;
  let totalCacheWriteTokens: number | null = null;
  let allCostNotConfigured = traceRows.length > 0;
  const modelCounts = new Map<string, number>();

  for (const unit of aliveUnits) {
    const trace = traceMap.get(unit.traceId);
    const model = normalizeModel(trace?.model ?? null);
    if (model) modelCounts.set(model, (modelCounts.get(model) ?? 0) + 1);

    const costConfigured =
      trace?.costSource !== "not_configured" && trace?.costSource !== "expected_but_missing";
    if (costConfigured) allCostNotConfigured = false;

    // Weight for proportioning: duration share within trace, fallback to even split
    const traceTotalDuration = traceDurationTotals.get(unit.traceId) ?? 0;
    const unitCount = traceUnitCounts.get(unit.traceId) ?? 1;
    const traceSpanCount = trace?.spanCount ?? unitCount;
    const weight = traceTotalDuration > 0
      ? unit.durationMs / traceTotalDuration
      : unit.spanCount / Math.max(traceSpanCount, 1);

    // Use fact-table SUM when available (real per-span cost); fall back to proportional
    // weight estimate for sessions that predate the classifier or have no fact rows.
    let costUsd: number | null = null;
    if (unit.hasFactData && unit.perModelCostAccum.size > 0) {
      // Sum across all model tiers for this unit
      let factSum = 0;
      for (const v of unit.perModelCostAccum.values()) factSum += v;
      costUsd = Math.round(factSum * 10_000) / 10_000;
      totalCostUsd = (totalCostUsd ?? 0) + costUsd;
    } else if (costConfigured && trace?.costUsd != null) {
      costUsd = Math.round(trace.costUsd * weight * 10_000) / 10_000;
      totalCostUsd = (totalCostUsd ?? 0) + costUsd;
    }

    const inputTokens = proportionInt(trace?.inputTokens, weight);
    const outputTokens = proportionInt(trace?.outputTokens, weight);
    const cacheReadTokens = proportionInt(trace?.cacheReadTokens, weight);
    const cacheWriteTokens = proportionInt(trace?.cacheWriteTokens, weight);

    if (inputTokens != null) totalInputTokens = (totalInputTokens ?? 0) + inputTokens;
    if (outputTokens != null) totalOutputTokens = (totalOutputTokens ?? 0) + outputTokens;
    if (cacheReadTokens != null) totalCacheReadTokens = (totalCacheReadTokens ?? 0) + cacheReadTokens;
    if (cacheWriteTokens != null) totalCacheWriteTokens = (totalCacheWriteTokens ?? 0) + cacheWriteTokens;

    // Status derives from trace.outcome — the single source of truth.
    // Per-span tool failures (_status_code=ERROR) are normal execution and must
    // NOT promote a node to "error". They are tracked separately in toolErrorCount.
    const nodeStatus = nodeStatusFromOutcome(trace?.outcome ?? null, trace?.endedAt ?? null);

    nodes.push(makeNode(unit, model, nodeStatus, costUsd, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens));
  }

  if (allCostNotConfigured && traceRows.length > 0) totalCostUsd = null;

  // Watcher facts were owner-classified before the walk knew the skill (spans had
  // no skill_name → 'DC'). A watcher node the walk identifies as a skill is owned
  // by its kind, as the native-cost path below does for every node (#296).
  for (const n of nodes) {
    if (!watcherTraces.has(n.traceId)) continue;
    if (n.ownerBucket !== null && n.ownerBucket !== "DC") continue;
    const ob = ownerBucketForKind(n.kind);
    if (ob) n.ownerBucket = ob;
  }

  // 7-post. Compute hierarchy fields (parentNodeId / childNodeIds / turnIdx) on alive nodes.
  //
  // parentChildMap keys are original unitIdx of the parent WorkUnit.
  // Children are original unitIdx values of alive child units.
  // Node ids are ${traceId}:${unitIdx} — unchanged.

  const nodeById = new Map<string, AgentNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  for (const [parentUnitIdx, childUnitIdxs] of parentChildMap) {
    const parentUnit = workUnits[parentUnitIdx];
    if (!parentUnit) continue;
    const parentNode = nodeById.get(`${parentUnit.traceId}:${parentUnit.unitIdx}`);
    if (!parentNode) continue;

    // Backfill source: the parent's Task-tool dispatches captured in childAgents[].
    // Each entry has {subagentType, prompt, description, outcome} from tool.input/output_summary.
    // We consume these in dispatch order, matched by subagentType to the child node's slug —
    // the prompt/outcome live on the parent's Task span, NOT on the child agent's own spans
    // (upstream gap: subagent runs in a separate trace tree; see issue #345).
    const dispatchPool = parentUnit.childAgents.slice(); // copy — we splice out as we consume

    let turnCounter = 1;
    for (const childUnitIdx of childUnitIdxs) {
      const childUnit = workUnits[childUnitIdx];
      if (!childUnit) continue;
      if (merged.has(childUnitIdx)) continue; // agents shouldn't merge, defensive
      const childNode = nodeById.get(`${childUnit.traceId}:${childUnit.unitIdx}`);
      if (!childNode) continue;

      childNode.parentNodeId = parentNode.id;
      childNode.turnIdx = turnCounter++;
      parentNode.childNodeIds.push(childNode.id);

      // Find the matching Task dispatch by subagentType. First match wins (FIFO order).
      const matchIdx = dispatchPool.findIndex((d) => d.subagentType === childUnit.slug);
      if (matchIdx >= 0) {
        const [match] = dispatchPool.splice(matchIdx, 1);
        // Backfill ask/outcome if the child's own spans didn't carry them.
        if (!childNode.userPromptText && match.prompt) {
          childNode.userPromptText = match.prompt;
        }
        if (!childNode.taskSubject && match.description) {
          childNode.taskSubject = match.description;
        }
        if (!childNode.responseText && match.outcome) {
          childNode.responseText = match.outcome;
        }
        if (!childNode.outcomeSummary && match.outcome) {
          childNode.outcomeSummary = match.outcome;
        }
        // Backfill durationMs from the parent's Task span — this is the sub-agent's true
        // wall-clock runtime. The agent's own spans (different trace, no parent_span_id) are
        // typically near-zero. Cost stays $0 since proportional allocation already ran with
        // the agent's pre-backfill duration; the parent retains the cost slice.
        if (childNode.durationMs === 0 && match.durationMs > 0) {
          childNode.durationMs = match.durationMs;
        }
      }
    }
  }

  // 7.9 Drop trivial session-bootstrap units. A top-level "naked" node that is pure
  // lifecycle (session.start + instructions metadata) — no user prompt, no response,
  // no tools, no files, no sub-agents, no cost — is not a conversation and not work;
  // it renders as an empty "Conversation" card (confirmed against the transcript: the
  // first real entry is the slash command, these spans are mode/permission/attachment
  // metadata). Safe to remove: it is top-level and childless, so no edges/parents reference it.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (
      n.kind === "naked" &&
      n.parentNodeId === null &&
      n.childNodeIds.length === 0 &&
      !n.userPromptText && !n.responseText && !n.assistantText && !n.outcomeSummary &&
      n.toolBreakdown.length === 0 &&
      n.filesTouched.length === 0 &&
      n.childAgents.length === 0 &&
      (n.updates?.length ?? 0) === 0 &&
      (n.costUsd === null || n.costUsd === 0)
    ) {
      nodes.splice(i, 1);
    }
  }

  // 7.95 Renumber display `order` after dropping hidden bootstrap units so it
  // starts at 1 (no gap from the removed #1). Mutates the order field only — does
  // NOT reorder the nodes array, so edge construction below is unaffected.
  [...nodes].sort((a, b) => a.order - b.order).forEach((n, i) => { n.order = i + 1; });

  // 8. Hierarchical edges:
  //    - Top-level: consecutive pairs among nodes where parentNodeId === null
  //    - Within-parent: consecutive children within each parent
  const edges: AgentEdge[] = [];

  // Top-level edges
  const topLevel = nodes.filter((n) => n.parentNodeId === null);
  for (let i = 0; i < topLevel.length - 1; i++) {
    edges.push({ from: topLevel[i].id, to: topLevel[i + 1].id });
  }

  // Within-parent edges
  for (const node of nodes) {
    if (node.childNodeIds.length > 1) {
      for (let i = 0; i < node.childNodeIds.length - 1; i++) {
        edges.push({ from: node.childNodeIds[i], to: node.childNodeIds[i + 1] });
      }
    }
  }

  // 9. Wall-clock totals
  const startTimes = traceRows.map((r) => r.startedAt?.getTime()).filter((t): t is number => t !== undefined);
  const endTimes = traceRows.map((r) => r.endedAt?.getTime()).filter((t): t is number => t !== undefined);
  const totalDurationMs = startTimes.length > 0 && endTimes.length > 0
    ? Math.max(...endTimes) - Math.min(...startTimes)
    : 0;

  // 10. Dominant model
  let dominantModel: string | null = null;
  let maxCount = 0;
  for (const [model, count] of modelCounts) {
    if (count > maxCount) { maxCount = count; dominantModel = model; }
  }

  // 11. Session status — derived from trace.outcome, same source as Traces view.
  // Per-span tool failures must not influence this; they are tracked in node.toolErrorCount.
  const hasErroredTrace = traceRows.some((t) => t.outcome === "errored");
  const hasActiveTrace = traceRows.some((t) => t.outcome === null && t.endedAt === null);

  // Live-by-recency: the watcher sets a trace's endedAt between bursts, so a
  // still-running session's nodes/phases falsely flip to "done" (e.g. Build shows
  // "Done" mid-run). If the latest span is recent, treat the session as live —
  // keep the most-recent top-level node (and thus its phase) "active", and report
  // overall status "active".
  const LIVE_WINDOW_NS = 120_000n * 1_000_000n; // 2 min
  let latestNs = 0n;
  for (const s of allSpans) { const v = s.startNs ?? 0n; if (v > latestNs) latestNs = v; }
  const liveByRecency = latestNs > 0n && BigInt(Date.now()) * 1_000_000n - latestNs < LIVE_WINDOW_NS;

  if (liveByRecency && !hasErroredTrace) {
    let latest: AgentNode | null = null;
    for (const n of nodes) {
      if (n.parentNodeId !== null) continue;
      if (!latest || n.startNs > latest.startNs) latest = n;
    }
    if (latest && latest.status === "done") latest.status = "active";
  }

  const sessionStatus: SessionAgentDag["status"] = hasErroredTrace
    ? "errored"
    : (hasActiveTrace || liveByRecency) ? "active" : "completed";

  // 12. Phase summaries — use top-level nodes only so merged children don't inflate counts
  const topLevelNodes = nodes.filter((n) => n.parentNodeId === null);
  const otherNodes = topLevelNodes.filter((n) => n.phase === "other");
  const discoverNodes = topLevelNodes.filter((n) => n.phase === "discover");
  const phases: SessionAgentDag["phases"] = {
    ...(discoverNodes.length > 0 ? { discover: buildPhaseSummary(topLevelNodes, "discover") } : {}),
    plan: buildPhaseSummary(topLevelNodes, "plan"),
    build: buildPhaseSummary(topLevelNodes, "build"),
    test: buildPhaseSummary(topLevelNodes, "test"),
    review: buildPhaseSummary(topLevelNodes, "review"),
    ...(otherNodes.length > 0 ? { other: buildPhaseSummary(topLevelNodes, "other") } : {}),
  };

  // 12.5 Native-first cost override (A2/A3/A4) — universal: toolkit, direct, 3p.
  // Claude Code's native `cost.usage` metric is the authoritative billed cost.
  // When present, correlate each cost point to the unit active at its timestamp
  // (nearest-preceding node by start_ns) and OVERRIDE per-node cost + per-model +
  // owner (derived from kind). This replaces the watcher's token-estimate
  // turn_cost_facts, which over-counts (all-opus assumption + re-summed cache
  // reads) and mis-owns (model spans → TK). The estimate remains the fallback
  // only when there is NO native cost. Reconciles every node to the true total.
  {
    const cpRes = await db.execute(sql`
      SELECT time_unix_nano AS ts, model, COALESCE(value_double, value_int) AS cost
      FROM metrics
      WHERE session_id_attr = ${sessionId}
        AND metric_name = 'claude_code.cost.usage'
        AND COALESCE(value_double, value_int) > 0
      ORDER BY time_unix_nano ASC
    `);
    const points = (((cpRes as { rows?: unknown[] }).rows ?? cpRes) as Array<{
      ts: number | string; model: string | null; cost: number | string;
    }>).map((r) => ({ ts: Number(r.ts), model: r.model, cost: Number(r.cost) }));
    const nativeTotal = points.reduce((s, p) => s + p.cost, 0);

    if (points.length > 0 && nativeTotal > 0) {
      // Surviving nodes sorted by start, for nearest-preceding assignment.
      const starts = nodes
        .map((n) => ({ id: n.id, startNs: n.startNs }))
        .filter((n) => n.startNs > 0)
        .sort((a, b) => a.startNs - b.startNs);
      const byNode = new Map<string, { cost: number; perModel: Map<string, number> }>();
      for (const p of points) {
        let target = starts.length > 0 ? starts[0].id : null;
        for (const s of starts) { if (s.startNs <= p.ts) target = s.id; else break; }
        if (!target) continue;
        const e = byNode.get(target) ?? { cost: 0, perModel: new Map<string, number>() };
        e.cost += p.cost;
        const tier = normalizeModel(p.model) ?? p.model ?? "unknown";
        e.perModel.set(tier, (e.perModel.get(tier) ?? 0) + p.cost);
        byNode.set(target, e);
      }
      for (const n of nodes) {
        const nat = byNode.get(n.id);
        if (nat) {
          n.costUsd = Math.round(nat.cost * 10_000) / 10_000;
          n.perModelCost = [...nat.perModel.entries()]
            .map(([modelTier, costUsd]) => ({ modelTier, costUsd }))
            .sort((a, b) => b.costUsd - a.costUsd);
        } else {
          n.costUsd = 0;          // no native cost in this unit's window — estimate was wrong
          n.perModelCost = null;
        }
        const ob = ownerBucketForKind(n.kind);
        if (ob) n.ownerBucket = ob;
      }
      totalCostUsd = Math.round(nativeTotal * 10_000) / 10_000;
    }
  }

  // 13. Title with fallback
  const title =
    (await extractSessionTitle(sessionId)) ??
    `Session · #${sessionId.slice(0, 8)}`;

  // 14. Session insights — deterministic, no extra DB queries
  const insights = computeInsights(topLevelNodes, totalCostUsd, totalDurationMs);

  return {
    sessionId, title, status: sessionStatus, totalDurationMs,
    totalCostUsd, totalInputTokens, totalOutputTokens,
    totalCacheReadTokens, totalCacheWriteTokens,
    dominantModel, phases, nodes, edges, insights,
  };
}
