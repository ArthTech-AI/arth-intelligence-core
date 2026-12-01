/**
 * read-model.ts — buildRunTimeline (plan B6a).
 *
 * One read model, two renderers (CLI + dashboard). Phase 1 source is the
 * transcript JSONL directly; routing and latency degrade to the contract's
 * labelled states until the proxy-log join (B5) and logs ingest (B10) exist.
 * Missing data is never rendered as 0 (SC-21).
 */
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import {
  RATE_CARD_DATE,
  RATE_CARD_VERSION,
  priceTurn,
  sumCostValues,
  type CostValue,
} from "@arth/shared";
import type { EngineDb } from "../state/db.js";
import { metrics, otelLogEvents, runPhases, runs, sessions, spans, traces } from "../state/schema.js";
import { countChainBreaks, extractTurns, type ExtractedTurn, type ExtractResult } from "./extract-turns.js";
import { buildQuality, computeAudit, type RecordedQuality } from "./quality-audit.js";
import { promises as fsp } from "node:fs";
import { defaultProjectsDir, listSessionTranscripts, SESSION_ID } from "./transcript-files.js";
import { loadExtract } from "./transcript-cache.js";
import { joinLogEvents, loadLogEvents, type LogEvent } from "./log-events.js";
import { clearIngestMemo, ingestSessionOnDemand, loadTurnFacts, type IngestFile } from "./turn-facts.js";
import {
  isRunningInDocker,
  joinTurns,
  loadProxyLog,
  routingOfLine,
  normalizeModelId,
  WINDOW_AFTER_MS,
  type JoinMatch,
  type ParsedProxyLog,
} from "./proxy-log.js";
import type { RunTimeline, TurnRow } from "./types.js";

/**
 * List price of one turn by exact model id. The ONE pricing behind the session
 * headline (timeline total), the Hub cost column and sessions_v1.total_cost, so
 * every surface shows the same rate-card number (#296).
 */
export function priceExtractedTurn(e: ExtractedTurn): ReturnType<typeof priceTurn> {
  return priceTurn(e.model, {
    input: e.input,
    cacheRead: e.cacheRead,
    cacheCreation: e.cacheCreation,
    cacheWrite5m: e.cacheWrite5m,
    cacheWrite1h: e.cacheWrite1h,
    output: e.output,
  }, {
    fast: e.speed === "fast",
    cacheCreationMissing: e.cacheCreationMissing,
    cacheReadMissing: e.cacheReadMissing,
  });
}

/**
 * USD of a set of turns, summed exactly as the timeline headline sums them.
 * No turns is a measured $0; turns that are all unpriced (unregistered model)
 * are null, never a guessed price. Partially priced sets sum the priced turns,
 * as the headline does.
 */
export function listPriceUsd(turns: readonly ExtractedTurn[]): number | null {
  const { total } = sumCostValues(turns.map((t) => priceExtractedTurn(t).cost));
  if (total.kind === "usd") return total.usd;
  if (total.kind === "local0") return 0;
  if (total.kind === "na" && total.reason === "no_turns") return 0;
  return null;
}

/** A session counts as live when its newest transcript was written within this window. */
export const LIVE_WINDOW_MS = 120_000;

/** Model ids in the Claude namespace (exact prefix; an endpoint may echo an alias — plan Risk 5). */
export function isClaudeModelId(model: string): boolean {
  return model.startsWith("claude-");
}

// ─── Inputs ───────────────────────────────────────────────────────────────────

export interface TranscriptInput {
  path: string;
  /** Raw JSONL. Ignored when `extracted` is given (the cached path passes ""). */
  text: string;
  mtimeMs: number;
  /** Already-parsed extraction (from the per-file cache). */
  extracted?: ExtractResult;
}

export interface PhaseSpan {
  skillName: string;
  /** Span start, epoch ms. */
  startMs: number;
}

export interface TimelineInput {
  sessionId: string;
  transcripts: TranscriptInput[];
  now: Date;
  /** Path of a READABLE arth-proxy log, when one is configured (the caller verifies readability). */
  proxyLogPath?: string | null;
  /** The parsed proxy log. When given, turns are joined to it (B5); with only `proxyLogPath` they stay unattributed. */
  proxyLog?: ParsedProxyLog | null;
  /** null = no span data available -> gaps.phase. */
  phaseSpans?: PhaseSpan[] | null;
  /** Data-source caveats to surface (e.g. stored facts without a transcript). */
  notices?: string[];
  /** OTEL log events of the session (B10). null/empty = exporter off: latency and errors stay n/a. */
  logEvents?: LogEvent[] | null;
  /** null = no run linkage -> quality "not_recorded" + gaps.quality. */
  recorded?: RecordedQuality | null;
  /** Eval-arm label "<armSpec>" or "<armSpec>+<configArm>" (EC-2). */
  evalLabel?: string | null;
  /**
   * Persisted turn_facts rows (B6b). When non-empty they are the source of the
   * turns; transcripts then only supply the live state and the audit
   * (transcript ids missing from facts). null/empty => JSONL fallback.
   */
  turnFacts?: ExtractedTurn[] | null;
}

export interface RunTimelineOpts {
  proxyLogPath?: string;
  /** Eval-arm label (see TimelineInput.evalLabel). */
  evalLabel?: string;
  /** Treat the process as running in Docker (the host proxy log is then not visible). Default: detected. */
  inDocker?: boolean;
  /** Override ~/.claude/projects (tests, sandboxes). */
  projectsDir?: string;
  now?: Date;
}

/** Missing cache usage field, or a 5m/1h split that disagrees with the cache-creation total. */
function hasCacheAnomaly(t: ExtractedTurn): boolean {
  if (t.cacheCreationMissing || t.cacheReadMissing) return true;
  return t.cacheWrite5m !== null && t.cacheWrite1h !== null && t.cacheWrite5m + t.cacheWrite1h !== t.cacheCreation;
}

/**
 * Proxy lane from evidence only. A guard=main_loop_repoint line proves the proxy
 * ran subagents-only for this session; a main-loop turn answered by a provider
 * proves a whole-session lane; otherwise the proxy's own start line says which
 * lane it was started with; otherwise unknown.
 */
function proxyMode(input: TimelineInput, rows: readonly TurnRow[], joined: Map<string, JoinMatch>): RunTimeline["mode"] {
  const log = input.proxyLog;
  if (log === undefined || log === null || rows.length === 0) return "proxy_lane_unknown";
  // Evidence is bounded to THIS session's time span (red-team A4): the guard scan covers the first turn's
  // start through the last turn's end plus the join window, and the lane comes from the latest proxy
  // start line at or before the first turn, never from a later restart.
  const firstMs = Math.min(...rows.map((r) => Date.parse(r.tsFirst)));
  const lastMs = Math.max(...rows.map((r) => Date.parse(r.tsLast)));
  const spanKnown = Number.isFinite(firstMs) && Number.isFinite(lastMs);
  const inSpan = (endMs: number): boolean => spanKnown && endMs >= firstMs && endMs <= lastMs + WINDOW_AFTER_MS;
  const sessionLines = new Set([
    ...[...joined.values()].map((m) => m.line),
    ...log.lines.filter((l) => l.sessionId === input.sessionId && inSpan(l.endMs)),
  ]);
  for (const l of sessionLines) if (l.flags.some((f) => f.startsWith("guard=main_loop_repoint:"))) return "proxy_subagents";
  const mainOnProvider = rows.some(
    (r) => !r.isSidechain && r.routing.match !== null && joined.get(r.messageId)?.line.upstream !== "anthropic",
  );
  if (mainOnProvider) return "proxy_whole_session";
  if (!spanKnown) return "proxy_lane_unknown";
  const start = [...log.starts].reverse().find((s) => s.endMs <= firstMs && s.subagentsOnly !== null);
  if (start !== undefined) return start.subagentsOnly ? "proxy_subagents" : "proxy_whole_session";
  return "proxy_lane_unknown";
}

// ─── Pure core ────────────────────────────────────────────────────────────────

function tsMs(iso: string): number {
  return Date.parse(iso);
}

function phaseFor(spansSorted: PhaseSpan[], turnStartMs: number): string | null {
  let found: string | null = null;
  for (const s of spansSorted) {
    if (s.startMs <= turnStartMs) found = s.skillName;
    else break;
  }
  return found;
}

export function buildTimelineFromTranscripts(input: TimelineInput): RunTimeline {
  const seen = new Set<string>();
  const extracted: ExtractedTurn[] = [];
  const results: ExtractResult[] = [];
  let unrecognizedAssistant = 0;
  let unrecognizedLines = 0;
  let apiErrorLines = 0;
  let usageDisagreements = 0;
  for (const t of input.transcripts) {
    const r = t.extracted !== undefined ? t.extracted : extractTurns(t.text);
    results.push(r);
    unrecognizedLines += r.unrecognized.length;
    unrecognizedAssistant += r.unrecognized.filter((u) => u.assistant).length;
    apiErrorLines += r.apiErrorLines;
    usageDisagreements += r.usageDisagreements;
    for (const turn of r.turns) {
      if (seen.has(turn.messageId)) continue; // main transcript is listed first and wins
      seen.add(turn.messageId);
      extracted.push(turn);
    }
  }
  // uuid set across ALL of the session's files (a subagent line may parent onto the main file).
  const chainBreaks = countChainBreaks(results);
  let missingFromFacts: number | undefined;
  if (input.turnFacts && input.turnFacts.length > 0) {
    // turn_facts is lossless for everything priced (speed and missing cache fields are stored):
    // no transcript is needed. The transcript only feeds the "missing from facts" audit.
    const factIds = new Set(input.turnFacts.map((f) => f.messageId));
    missingFromFacts = extracted.filter((t) => !factIds.has(t.messageId)).length;
    extracted.length = 0;
    for (const f of input.turnFacts) extracted.push(f);
    usageDisagreements = input.turnFacts.filter((f) => f.usageDisagree).length; // from the stored flag, not the transcript
  }
  extracted.sort((a, b) => {
    const d = tsMs(a.tsFirst) - tsMs(b.tsFirst);
    return Number.isNaN(d) || d === 0 ? 0 : d; // stable: keeps file order on ties
  });

  const logJoin = joinLogEvents(
    extracted.map((t) => ({ messageId: t.messageId, requestId: t.requestId })),
    input.logEvents,
  );
  const hasProxyLog =
    (typeof input.proxyLogPath === "string" && input.proxyLogPath !== "") ||
    (input.proxyLog !== undefined && input.proxyLog !== null);
  const joined: Map<string, JoinMatch> =
    input.proxyLog === undefined || input.proxyLog === null
      ? new Map()
      : joinTurns(
          extracted.map((t) => ({ messageId: t.messageId, requestId: t.requestId, model: t.model, tsLastMs: Date.parse(t.tsLast) })),
          input.proxyLog.lines,
          input.sessionId,
        );
  let proxyMismatches = 0;
  const phaseSpans =
    input.phaseSpans === null || input.phaseSpans === undefined
      ? null
      : [...input.phaseSpans].sort((a, b) => a.startMs - b.startMs);

  const routingFor = (e: ExtractedTurn): TurnRow["routing"] => {
    const m = joined.get(e.messageId);
    if (m === undefined) {
      return {
        reason: hasProxyLog ? "unattributed" : "no_proxy_log",
        answered: e.model,
        requested: null,
        flags: [],
        traceLine: e.routingLine,
        match: null,
      };
    }
    const r = routingOfLine(m.line);
    const flags = [...r.flags];
    if (m.match === "window" && m.noSessionId) flags.push("window, no session id");
    // LABEL TRUTH: the transcript model answered. If the proxy says otherwise, say so. Only EXACT
    // (request-id) matches can raise a mismatch: a window match already required the models to agree,
    // and a wrong join must never be reported as a mislabel. Both sides are normalised (A10).
    if (m.match === "exact" && r.answered !== null && normalizeModelId(r.answered) !== normalizeModelId(e.model)) {
      flags.push(`answered_mismatch:${r.answered}`);
      proxyMismatches++;
    }
    return { reason: r.reason, answered: e.model, requested: r.requested, flags, traceLine: e.routingLine, match: m.match };
  };

  const rows: TurnRow[] = extracted.map((e, i) => {
    const priced = priceExtractedTurn(e);
    const denom = e.input + e.cacheRead + e.cacheCreation;
    return {
      index: i + 1,
      messageId: e.messageId,
      requestId: e.requestId,
      tsFirst: e.tsFirst,
      tsLast: e.tsLast,
      model: e.model,
      isSidechain: e.isSidechain,
      provider: priced.provider,
      phase: phaseSpans ? phaseFor(phaseSpans, tsMs(e.tsFirst)) : null,
      tokens: {
        input: e.input,
        cacheRead: e.cacheReadMissing ? null : e.cacheRead,
        cacheCreation: e.cacheCreationMissing ? null : e.cacheCreation,
        cacheWrite5m: e.cacheWrite5m,
        cacheWrite1h: e.cacheWrite1h,
        output: e.output,
      },
      cacheHitPct:
        e.cacheReadMissing || e.cacheCreationMissing || denom === 0 ? null : Math.round((e.cacheRead / denom) * 1000) / 10,
      cost: priced.cost,
      costSplit: priced.costSplit,
      routing: routingFor(e),
      latency: logJoin.exporterOn
        ? (logJoin.latency.get(e.messageId) ?? { kind: "na" as const, reason: "no_match" as const })
        : { kind: "na" as const, reason: "logs_exporter_off" as const },
      error: logJoin.error.get(e.messageId) ?? null,
    };
  });

  // Totals and per-model breakdown (sum usd only; SC-2).
  const totalSum = sumCostValues(rows.map((r) => r.cost));
  const byModel = new Map<string, { provider: TurnRow["provider"]; costs: CostValue[] }>();
  for (const r of rows) {
    const g = byModel.get(r.model) ?? { provider: r.provider, costs: [] };
    g.costs.push(r.cost);
    byModel.set(r.model, g);
  }
  const models = [...byModel.entries()]
    .map(([model, g]) => ({
      model,
      provider: g.provider,
      turns: g.costs.length,
      cost: sumCostValues(g.costs).total,
    }))
    .sort((a, b) => b.turns - a.turns || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  const unregisteredModels = models.filter((m) => m.provider === "unknown").map((m) => m.model).sort();

  // Eval arm (EC-2): split the label on "+", majority of main-loop turns decides.
  let evalArm: RunTimeline["evalArm"] = null;
  let evalMainClaudeTurns = 0;
  if (typeof input.evalLabel === "string" && input.evalLabel !== "") {
    const main = rows.filter((r) => !r.isSidechain);
    evalMainClaudeTurns = main.filter((r) => isClaudeModelId(r.model)).length;
    evalArm = {
      tag: input.evalLabel,
      armSpec: input.evalLabel.split("+")[0]!,
      mainLoopOnClaude: main.length > 0 && evalMainClaudeTurns * 2 > main.length,
    };
  }

  let mode: RunTimeline["mode"];
  if (evalArm !== null) mode = "eval_arm";
  else if (rows.length === 0) mode = "unknown";
  else if (hasProxyLog) mode = proxyMode(input, rows, joined);
  // "direct" needs evidence we do not have. NOTE: the OTEL `anthropic.custom_base_url` attribute is a
  // BOOLEAN ("a custom base URL is set"), not the URL, so it cannot tell a proxy from a direct endpoint
  // (T0 captures 1-5). "direct" therefore still needs other evidence (e.g. a recorded base URL or a
  // proxy-free eval cell descriptor); without it non-Claude ids with no proxy log are "unknown".
  else mode = rows.every((r) => isClaudeModelId(r.model)) ? "plain" : "unknown";

  const extractedById = new Map(extracted.map((t) => [t.messageId, t] as const));
  const audit = computeAudit({
    proxyMismatches,
    evalArmMainLoopClaudeTurns: evalArm?.mainLoopOnClaude ? evalMainClaudeTurns : 0,
    unregisteredModelCount: unregisteredModels.length,
    unrecognizedAssistantLines: unrecognizedAssistant,
    chainBreaks,
    unrecognizedLines,
    apiErrorLines,
    usageDisagreements,
    cacheAnomalies: rows.filter((r) => hasCacheAnomaly(extractedById.get(r.messageId)!)).length,
    ...(missingFromFacts !== undefined ? { missingFromFacts } : {}),
    now: input.now,
  });
  const { quality, qualityGap } = buildQuality(input.recorded ?? null, audit);

  const gaps: RunTimeline["gaps"] = {
    router: "not_yet_linked",
    decisions: "not_yet_linked", // Arth Decisions
    memory: "not_yet_linked",
    nexus: "not_yet_linked",
  };
  if (phaseSpans === null || phaseSpans.length === 0) gaps.phase = "not_yet_linked";
  if (qualityGap) gaps.quality = "not_yet_linked";

  const newest = input.transcripts.reduce((m, t) => Math.max(m, t.mtimeMs), 0);

  return {
    sessionId: input.sessionId,
    live: input.transcripts.length > 0 && input.now.getTime() - newest <= LIVE_WINDOW_MS,
    rateVersion: RATE_CARD_VERSION,
    rateDate: RATE_CARD_DATE,
    mode,
    evalArm,
    total: totalSum.total,
    // A line that looks like an assistant turn but could not be read may hold unpriced usage.
    totalPartial: totalSum.partial || unrecognizedAssistant > 0,
    models,
    unregisteredModels,
    attribution: {
      matchedExact: rows.filter((r) => r.routing.match === "exact").length,
      matchedWindow: rows.filter((r) => r.routing.match === "window").length,
      unattributed: hasProxyLog ? rows.filter((r) => r.routing.match === null).length : 0,
      noProxyLog: hasProxyLog ? 0 : rows.length,
      notes: input.proxyLog && input.proxyLog.truncated ? ["proxy log truncated to last 64 MB"] : [],
    },
    notices: input.notices ? [...input.notices] : [],
    logsExporter: logJoin.exporterOn ? "on" : "off",
    errorDataPresent: logJoin.exporterOn,
    unmatchedErrors: logJoin.unmatchedErrors,
    gaps,
    quality,
    firstRun: rows.length === 0,
    turns: rows,
  };
}

// ─── DB-backed loaders (best effort; failure degrades to gaps) ────────────────

export async function loadPhaseSpans(db: EngineDb, sessionId: string): Promise<PhaseSpan[] | null> {
  try {
    const rows = await db
      .select({ skillName: spans.skillName, startNs: spans.startNs })
      .from(spans)
      .innerJoin(traces, eq(spans.traceId, traces.traceId))
      .where(and(eq(traces.sessionId, sessionId), isNotNull(spans.skillName), isNotNull(spans.startNs)))
      .orderBy(asc(spans.startNs));
    const out: PhaseSpan[] = [];
    for (const r of rows) {
      if (r.skillName === null || r.startNs === null) continue;
      out.push({ skillName: r.skillName, startMs: Number(r.startNs / 1_000_000n) });
    }
    return out;
  } catch {
    return null;
  }
}

/** Recorded outcome / tests / review verdict via sessions_v1.runId -> runs / run_phases. */
export async function loadRecordedQuality(
  db: EngineDb,
  sessionId: string,
): Promise<RecordedQuality | null> {
  try {
    const [s] = await db
      .select({ runId: sessions.runId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!s || s.runId === null) return null;
    const [run] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, s.runId))
      .limit(1);
    if (!run) return null;
    const phases = await db
      .select({ phase: runPhases.phase, status: runPhases.status, phaseIdx: runPhases.phaseIdx })
      .from(runPhases)
      .where(eq(runPhases.runId, s.runId))
      .orderBy(asc(runPhases.phaseIdx));
    const last = (name: string): string | null => {
      let v: string | null = null;
      for (const p of phases) if (p.phase === name) v = p.status;
      return v;
    };
    return { outcome: run.status, tests: last("qa"), reviewVerdict: last("review_pr") };
  } catch {
    return null;
  }
}

/**
 * Parse an eval-runner experiment tag `eval:<set>:<task>:<label>:<rep>[:<stage>]`
 * (claude-agents scripts/lib/eval_runner.py `_experiment_tag`) into its arm
 * label. The label may itself contain ":" (provider:model_key), so the rep is
 * the LAST purely numeric segment after the task. Returns null when the tag is
 * not an eval tag or has no such segment.
 */
export function parseEvalTag(tag: string): string | null {
  if (!tag.startsWith("eval:")) return null;
  const parts = tag.split(":");
  // parts: ["eval", set, task, ...label..., rep, (stage)]
  let rep = -1;
  for (let i = parts.length - 1; i >= 4; i--) {
    if (/^\d+$/.test(parts[i]!)) {
      rep = i;
      break;
    }
  }
  if (rep < 4) return null;
  const label = parts.slice(3, rep).join(":");
  return label === "" ? null : label;
}

/**
 * The eval-arm label recorded for a session: the `arth.experiment` OTEL
 * resource attribute as persisted on traces.attributes and metrics.attributes
 * (watcher.ts pullResourceAttrs; persist.ts) and on the allowlisted attributes of
 * otel_log_events (B9). Only eval-runner tags count
 * (auto-experiment tags are not eval labels). Several distinct labels => null
 * (never guessed).
 */
export async function loadEvalLabel(db: EngineDb, sessionId: string): Promise<string | null> {
  try {
    const tagExpr = (col: typeof traces.attributes | typeof metrics.attributes) =>
      sql<string | null>`${col}->>'arth.experiment'`;
    const fromTraces = await db
      .selectDistinct({ tag: tagExpr(traces.attributes) })
      .from(traces)
      .where(eq(traces.sessionId, sessionId));
    const fromMetrics = await db
      .selectDistinct({ tag: tagExpr(metrics.attributes) })
      .from(metrics)
      .where(eq(metrics.sessionIdAttr, sessionId));
    // OTEL logs (api_request events carry the allowlisted arth.experiment attribute; Phase 4 / B9)
    const fromLogs = await db
      .selectDistinct({ tag: sql<string | null>`${otelLogEvents.attributes}->>'arth.experiment'` })
      .from(otelLogEvents)
      .where(eq(otelLogEvents.sessionId, sessionId));
    const labels = new Set<string>();
    for (const r of [...fromTraces, ...fromMetrics, ...fromLogs]) {
      if (typeof r.tag !== "string") continue;
      const l = parseEvalTag(r.tag);
      if (l !== null) labels.add(l);
    }
    return labels.size === 1 ? [...labels][0]! : null;
  } catch {
    return null;
  }
}

/** True when the session is known to the engine (sessions_v1 or traces). */
async function sessionKnown(db: EngineDb, sessionId: string): Promise<boolean> {
  try {
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (s) return true;
    const [t] = await db
      .select({ id: traces.traceId })
      .from(traces)
      .where(eq(traces.sessionId, sessionId))
      .limit(1);
    if (t) return true;
    const [l] = await db
      .select({ id: otelLogEvents.id })
      .from(otelLogEvents)
      .where(eq(otelLogEvents.sessionId, sessionId))
      .limit(1);
    return Boolean(l);
  } catch {
    return false;
  }
}

async function isReadableFile(p: string): Promise<boolean> {
  try {
    if (!(await fsp.stat(p)).isFile()) return false;
    await fsp.access(p, fsp.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does the session exist? True when it has a transcript on disk, or (with a db)
 * a sessions_v1 / traces row. An id that fails the session-id pattern never exists.
 */
export async function sessionExists(
  db: EngineDb | null,
  sessionId: string,
  projectsDir?: string,
): Promise<boolean> {
  if (!SESSION_ID.test(sessionId)) return false;
  if ((await listSessionTranscripts(sessionId, projectsDir ?? defaultProjectsDir())).length > 0) return true;
  return db !== null && (await sessionKnown(db, sessionId));
}

// ─── Contract entry point ─────────────────────────────────────────────────────

/**
 * Build the per-turn timeline for a session.
 *
 * `db` may be null for JSONL-only use (CLI v0 without a database). This widens
 * the plan's contract (`db: EngineDb`), approved by the team lead. A null db
 * never means "no data": `firstRun` is true only when no turns were found.
 * With a null db, phase, recorded quality and the eval label degrade to
 * labelled gaps / "not_recorded" / evalArm null; it never throws.
 *
 * With a db (B4b/B6b): stale or missing turn_facts are (re)ingested from the
 * transcripts on demand, then turn_facts is the source of the turns. Without
 * rows (or if the table is unavailable) the JSONL is used. Stored facts whose
 * transcript is gone are SHOWN, labelled in `notices` (never hidden as orphans). The eval label comes from the persisted `arth.experiment`
 * attribute unless `opts.evalLabel` is given.
 */
export async function buildRunTimeline(
  db: EngineDb | null,
  sessionId: string,
  opts?: RunTimelineOpts,
): Promise<RunTimeline> {
  // Stat first; parse only files whose (path, mtime, size) changed since the last call.
  const descs = await listSessionTranscripts(sessionId, opts?.projectsDir ?? defaultProjectsDir());
  const extracts = await Promise.all(descs.map((d) => loadExtract(d)));
  const files = descs.map((d, i) => ({ path: d.path, mtimeMs: d.mtimeMs, size: d.size, extracted: extracts[i]! }));
  const ingestFiles: IngestFile[] = files.map((f) => ({
    path: f.path,
    mtimeMs: f.mtimeMs,
    size: f.size,
    turns: f.extracted.turns,
  }));
  // A configured proxy log that is missing or unreadable is no evidence: reason stays no_proxy_log.
  // In Docker the host proxy log is not visible: no_proxy_log, never a guess.
  const inDocker = opts?.inDocker !== undefined ? opts.inDocker : isRunningInDocker();
  const proxyLogPath =
    !inDocker && opts?.proxyLogPath !== undefined && (await isReadableFile(opts.proxyLogPath)) ? opts.proxyLogPath : null;
  const proxyLog = proxyLogPath === null ? null : await loadProxyLog(proxyLogPath);
  let phaseSpans: PhaseSpan[] | null = null;
  let recorded: RecordedQuality | null = null;
  let evalLabel: string | null = opts?.evalLabel ?? null;
  let facts: ExtractedTurn[] | null = null;
  let logEvents: LogEvent[] | null = null;
  const notices: string[] = [];
  if (db !== null) {
    if (files.length > 0) {
      const out = await ingestSessionOnDemand(db, sessionId, ingestFiles);
      if (out.error !== null) notices.push(`turn facts could not be stored (${out.error}); showing the transcript`);
    }
    let loaded: ExtractedTurn[] = [];
    try {
      loaded = await loadTurnFacts(db, sessionId);
      if (loaded.length === 0 && files.length > 0) {
        // The memo said "ingested" but the rows are gone (e.g. the table was wiped): ingest once more.
        clearIngestMemo(sessionId);
        const out = await ingestSessionOnDemand(db, sessionId, ingestFiles);
        if (out.error !== null && notices.length === 0) notices.push(`turn facts could not be stored (${out.error}); showing the transcript`);
        loaded = await loadTurnFacts(db, sessionId);
      }
    } catch {
      loaded = []; // table missing/unreachable: JSONL fallback
    }
    if (loaded.length > 0) {
      facts = loaded;
      // Stored facts are history: show them even when the transcript is gone, and say so (A7).
      if (files.length === 0) notices.push("transcript no longer on disk; showing stored facts");
    }
    [phaseSpans, recorded, logEvents] = await Promise.all([
      loadPhaseSpans(db, sessionId),
      loadRecordedQuality(db, sessionId),
      loadLogEvents(db, sessionId),
    ]);
    if (evalLabel === null) evalLabel = await loadEvalLabel(db, sessionId);
  }
  return buildTimelineFromTranscripts({
    sessionId,
    transcripts: files.map((f) => ({ path: f.path, text: "", mtimeMs: f.mtimeMs, extracted: f.extracted })),
    now: opts?.now ?? new Date(),
    proxyLogPath: proxyLog === null ? null : proxyLogPath,
    proxyLog,
    phaseSpans,
    recorded,
    logEvents,
    notices,
    evalLabel,
    turnFacts: facts,
  });
}
