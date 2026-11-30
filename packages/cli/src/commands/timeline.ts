/**
 * timeline.ts — CLI command: arth timeline <sessionId|latest>
 *
 * Per-turn answer to "which model answered, why, and what did it cost".
 * Reads the Claude Code transcript JSONL through the shared read model
 * (buildRunTimeline). With DATABASE_URL set (never defaulted) and reachable it
 * also ingests turn_facts on demand and reads the eval label, phase and
 * recorded quality from the DB; otherwise it is JSONL-only.
 *
 *   --turn N          detail for one turn
 *   --json            print the RunTimeline exactly (filters apply to text output only)
 *   --model <id>      only turns answered by this exact model id
 *   --errors          only turns with an error
 *   --reason <r>      only turns with this routing reason
 *   --sort latency    slowest first (turns without latency last)
 *
 * Honours NO_COLOR. Costs: every dollar value carries a label; missing data is
 * never rendered as 0.
 */

import { Command, InvalidArgumentError } from "commander";
import { Chalk } from "chalk";
import { sql } from "drizzle-orm";
import {
  buildRunTimeline,
  createDb,
  closeDb,
  type EngineDb,
  findLatestSessionId,
  sessionExists,
  resolveProxyLogPath,
  TranscriptReadError,
  type CostValue,
  type RoutingReason,
  type RunTimeline,
  type TurnRow,
} from "@arth/engine";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TimelineOptions {
  turn?: number;
  json?: boolean;
  model?: string;
  errors?: boolean;
  reason?: string;
  sort?: string;
}

export interface TimelineEnv {
  projectsDir?: string;
  proxyLogPath?: string;
  /** Override Docker detection (tests). */
  inDocker?: boolean;
  now?: Date;
  color?: boolean;
  /**
   * PostgreSQL URL. When set and reachable, turn_facts are ingested on demand and
   * read, and phase / recorded quality / eval label come from the DB. Empty or
   * unreachable => JSONL only. Never defaulted: a read command must not touch a
   * database the user did not point it at.
   */
  databaseUrl?: string;
}

export interface TimelineResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const REASONS: readonly RoutingReason[] = [
  "repoint",
  "fallback",
  "proxy_plain",
  "no_proxy_log",
  "unattributed",
];

// ─── Formatting ───────────────────────────────────────────────────────────────

/** Dollar amount to 4 places; a positive amount below $0.0001 is never shown as $0.0000. */
export function fmtUsd(usd: number): string {
  if (usd > 0 && usd < 0.0001) return "<$0.0001";
  return `$${usd.toFixed(4)}`;
}

/** A CostValue as text. Every $ has a label; unknown/na never become 0. */
export function fmtCostValue(c: CostValue): string {
  switch (c.kind) {
    case "usd":
      return c.label === "estimate"
        ? `${fmtUsd(c.usd)} estimate`
        : `${fmtUsd(c.usd)} list-price est.`;
    case "local0":
      return "$0.00 local";
    case "unknown":
      return "price unknown";
    case "na":
      return `n/a (${c.reason})`;
  }
}

function fmtTokens(n: number | null): string {
  return n === null ? "not recorded" : n.toLocaleString("en-US");
}

function fmtTime(iso: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return m ? m[1]! : iso;
}

function fmtLatency(l: TurnRow["latency"]): string {
  return l.kind === "ms" ? `${l.ms}ms` : "n/a";
}

function fmtCache(p: number | null): string {
  return p === null ? "n/a" : `${p.toFixed(1)}%`;
}

/** Strip C0/C1 control characters (ESC included) from transcript-derived text before it reaches a terminal. */
export function san(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Sanitised deep copy for text rendering; --json keeps raw values (JSON escaping is already safe). */
function sanitized<T>(v: T): T {
  return JSON.parse(JSON.stringify(v), (_k, x: unknown) => (typeof x === "string" ? san(x) : x)) as T;
}

const MODEL_COL = 34;

/** Fit text into a column of `n` chars (including a trailing gap): truncate with an ellipsis. --json keeps the full id. */
export function fitColumn(s: string, n: number): string {
  const max = n - 1;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

// ─── Filters ──────────────────────────────────────────────────────────────────

export function filterTurns(turns: TurnRow[], opts: TimelineOptions): TurnRow[] {
  let out = turns.filter((t) => {
    if (opts.model !== undefined && t.model !== opts.model) return false;
    if (opts.errors === true && t.error === null) return false;
    if (opts.reason !== undefined && t.routing.reason !== opts.reason) return false;
    return true;
  });
  if (opts.sort === "latency") {
    out = [...out].sort((a, b) => {
      const al = a.latency.kind === "ms" ? a.latency.ms : null;
      const bl = b.latency.kind === "ms" ? b.latency.ms : null;
      if (al === null && bl === null) return a.index - b.index;
      if (al === null) return 1;
      if (bl === null) return -1;
      return bl - al || a.index - b.index;
    });
  }
  return out;
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function headerSentence(tl: RunTimeline): string {
  const t = tl.total;
  let money: string;
  if (t.kind === "usd") {
    money =
      `${fmtUsd(t.usd)} ` +
      (t.label === "estimate" ? "estimate" : "list-price estimate, not billed");
    if (tl.totalPartial) money += " (partial: some turns unpriced)";
  } else if (t.kind === "local0") {
    money = "$0.00 local";
  } else {
    money = fmtCostValue(t);
  }
  return `${money} · ${tl.models.length} model${tl.models.length === 1 ? "" : "s"} · ${tl.mode}${tl.live ? " · Live (in progress)" : ""}`;
}

function pushUnmatchedErrors(lines: string[], tl: RunTimeline, all: boolean): void {
  if (tl.unmatchedErrors.length === 0) return;
  const list = all ? tl.unmatchedErrors : tl.unmatchedErrors.slice(-5);
  lines.push(
    `API errors without a transcript turn: ${tl.unmatchedErrors.length}${list.length < tl.unmatchedErrors.length ? " (newest 5; use --errors for all)" : ""}`,
  );
  for (const e of list) {
    lines.push(`  ${e.ts} ${e.type}${e.model !== null ? ` ${e.model}` : ""}${e.attempts !== null ? ` (attempts ${e.attempts})` : ""}`);
    lines.push(`    cause: ${e.cause}`); // already capped at 500 chars at ingest; the decisive text is often at the end
    lines.push(`    next:  ${e.nextStep}`);
  }
}

export function renderTimeline(raw: RunTimeline, opts: TimelineOptions, color: boolean, dbUsed = false): string {
  const shownIdx = new Set(filterTurns(raw.turns, opts).map((t) => t.index));
  const tl = sanitized(raw);
  const c = new Chalk({ level: color ? 1 : 0 });
  const lines: string[] = [];
  lines.push(c.cyan.bold(`arth timeline — session ${tl.sessionId}`));

  if (tl.firstRun) {
    lines.push("");
    lines.push("No turns found for this session.");
    lines.push(
      c.dim("Looked for a Claude Code transcript under ~/.claude/projects/*/<sessionId>.jsonl."),
    );
    // A session whose every request failed has no assistant turn, but its OTEL errors still explain why.
    if (tl.errorDataPresent) pushUnmatchedErrors(lines, tl, true);
    return lines.join("\n") + "\n";
  }

  lines.push(headerSentence(tl));
  if (tl.evalArm !== null) {
    lines.push(
      `eval arm: ${tl.evalArm.tag} (spec ${tl.evalArm.armSpec})` +
        (tl.evalArm.mainLoopOnClaude
          ? c.red.bold(" — main loop ran on Claude, not the arm's model")
          : ""),
    );
  }
  lines.push("");
  lines.push("Models:");
  for (const m of tl.models) {
    lines.push(`  ${pad(m.model, 44)} ${pad(`${m.turns} turn${m.turns === 1 ? "" : "s"}`, 10)} ${fmtCostValue(m.cost)}`);
  }
  lines.push("");

  const order = filterTurns(tl.turns, opts);
  const shown = order.filter((t) => shownIdx.has(t.index));
  const filtered =
    opts.model !== undefined || opts.errors === true || opts.reason !== undefined;
  // --errors with no error source must not read as "no errors".
  const errorsUnavailable = opts.errors === true && !tl.errorDataPresent;
  if (errorsUnavailable) {
    lines.push(
      "Errors: error detail needs the OTEL logs exporter (not enabled), so per-turn errors cannot be listed.",
    );
    lines.push(`${tl.quality.audit.apiErrorLines} API error line(s) in transcript`);
  } else {
    lines.push(
      c.bold(
        `${pad("#", 4)}${pad("time", 10)}${pad("model", 34)}${pad("routing", 14)}${pad("cost", 24)}${pad("cache", 8)}${pad("latency", 9)}status`,
      ),
    );
    if (shown.length === 0) {
      lines.push(c.dim(filtered ? "  (no turns match the filter)" : "  (no turns)"));
    }
  }
  for (const t of errorsUnavailable ? [] : shown) {
    const model = (t.isSidechain ? "sub " : "") + t.model;
    // "ok" only when error data exists and is clean; with no error source the turn is not checked.
    const status = t.error !== null ? `ERR ${t.error.type}` : tl.errorDataPresent ? "ok" : "\u2014";
    lines.push(
      `${pad(String(t.index), 4)}${pad(fmtTime(t.tsFirst), 10)}${pad(fitColumn(model, MODEL_COL), MODEL_COL)}${pad(t.routing.reason, 14)}${pad(fmtCostValue(t.cost), 24)}${pad(fmtCache(t.cacheHitPct), 8)}${pad(fmtLatency(t.latency), 9)}${status}`,
    );
  }
  if (!errorsUnavailable && (filtered || opts.sort !== undefined)) {
    lines.push(c.dim(`showing ${shown.length} of ${tl.turns.length} turns`));
  }

  lines.push("");
  lines.push(`Rate card: ${tl.rateVersion} (${tl.rateDate}). Costs are list-price estimates, not billed amounts.`);
  if (tl.unregisteredModels.length > 0) {
    lines.push(`Unregistered models (price unknown): ${tl.unregisteredModels.join(", ")}`);
  }
  const a = tl.attribution;
  const unattributed = a.unattributed + a.noProxyLog;
  lines.push(
    `Routing: ${unattributed} of ${tl.turns.length} turns unattributed` +
      ` (exact ${a.matchedExact} · window ${a.matchedWindow} · unattributed ${a.unattributed} · no proxy log ${a.noProxyLog})`,
  );
  for (const n of [...a.notes, ...tl.notices]) lines.push(`Note: ${n}`);
  if (!tl.errorDataPresent) {
    lines.push("Latency and errors: n/a \u2014 OTEL logs exporter off (status \u2014 = not checked). Enable it with `arth otel-setup` (OTEL_LOGS_EXPORTER=otlp, OTLP protocol http/json).");
  } else {
    const joined = tl.turns.filter((t) => t.latency.kind === "ms").length;
    lines.push(`Latency: ${joined} of ${tl.turns.length} turns joined to OTEL by request id; status ok = no error recorded.`);
  }
  if (tl.errorDataPresent && !errorsUnavailable) pushUnmatchedErrors(lines, tl, opts.errors === true);
  if (tl.quality.audit.apiErrorLines > 0 && !errorsUnavailable) {
    lines.push(`${tl.quality.audit.apiErrorLines} API error line(s) in transcript`);
  }
  if (tl.evalArm === null) {
    lines.push(dbUsed ? "eval label: none recorded for this session" : "eval label: not linked (needs DB)");
  }
  const gapKeys = Object.keys(tl.gaps);
  if (gapKeys.length > 0) lines.push(`Not yet linked: ${gapKeys.join(", ")}`);
  const q = tl.quality;
  lines.push(`Quality: outcome ${q.outcome} · tests ${q.tests} · review ${q.reviewVerdict}`);
  const flags: string[] = [];
  if (q.audit.mislabelledModels > 0) flags.push(`${q.audit.mislabelledModels} mislabelled model turn(s)`);
  if (q.audit.staleRate) flags.push("rate card stale or model unregistered");
  if (q.audit.missingTurns > 0) flags.push(`${q.audit.missingTurns} missing turn(s)/chain break(s)`);
  if (q.audit.unrecognizedLines > 0) flags.push(`unrecognized lines: ${q.audit.unrecognizedLines}`);
  if (q.audit.usageDisagreements > 0) flags.push(`usage_disagreement: ${q.audit.usageDisagreements}`);
  if (q.audit.cacheAnomalies > 0) flags.push(`${q.audit.cacheAnomalies} turn(s) with missing/inconsistent cache usage fields`);
  lines.push(`Data audit: ${flags.length === 0 ? "no issues found" : flags.join("; ")}`);
  return lines.join("\n") + "\n";
}

export function renderTurnDetail(rawTl: RunTimeline, rawT: TurnRow, color: boolean): string {
  const tl = sanitized(rawTl);
  const t = sanitized(rawT);
  const c = new Chalk({ level: color ? 1 : 0 });
  const L: string[] = [];
  L.push(c.cyan.bold(`arth timeline — session ${tl.sessionId} — turn ${t.index} of ${tl.turns.length}`));
  L.push("");
  L.push(`Answered by:  ${t.model} (${t.provider})${t.isSidechain ? " [subagent]" : ""}`);
  L.push(`Message id:   ${t.messageId}`);
  L.push(`Request id:   ${t.requestId ?? "not recorded"}`);
  L.push(`Time:         ${t.tsFirst} -> ${t.tsLast}`);
  L.push(`Phase:        ${t.phase ?? "not yet linked"}`);
  L.push("");
  L.push("Why (routing):");
  L.push(`  reason:     ${t.routing.reason}`);
  L.push(`  requested:  ${t.routing.requested ?? "not recorded"}`);
  L.push(`  flags:      ${t.routing.flags.length === 0 ? "none" : t.routing.flags.join(", ")}`);
  L.push(`  trace line (as written by the assistant): ${t.routing.traceLine ?? "no trace line for this turn"}`);
  L.push("");
  L.push("What (tokens):");
  L.push(`  input:          ${fmtTokens(t.tokens.input)}`);
  L.push(`  cache read:     ${fmtTokens(t.tokens.cacheRead)}`);
  L.push(`  cache creation: ${fmtTokens(t.tokens.cacheCreation)}`);
  if (t.tokens.cacheCreation === null) {
    L.push("    5m/1h split: not recorded");
  } else if (t.tokens.cacheWrite5m !== null && t.tokens.cacheWrite1h !== null) {
    L.push(`    5m: ${fmtTokens(t.tokens.cacheWrite5m)}   1h: ${fmtTokens(t.tokens.cacheWrite1h)}`);
  } else {
    L.push("    5m/1h split: not recorded");
  }
  L.push(`  output:         ${fmtTokens(t.tokens.output)}`);
  L.push(`  cache hit:      ${fmtCache(t.cacheHitPct)}  (cache read / (input + cache read + cache creation))`);
  L.push("");
  L.push("How much:");
  L.push(`  uncached input: ${fmtCostValue(t.costSplit.uncached)}`);
  L.push(`  cache read:     ${fmtCostValue(t.costSplit.cacheRead)}`);
  L.push(`  cache write:    ${fmtCostValue(t.costSplit.cacheWrite)}`);
  L.push(`  output:         ${fmtCostValue(t.costSplit.output)}`);
  L.push(`  total:          ${fmtCostValue(t.cost)}`);
  L.push(`  rate card ${tl.rateVersion} (${tl.rateDate}); list-price estimate, not a billed amount.`);
  L.push("");
  L.push("When:");
  if (t.latency.kind === "ms") {
    L.push(`  latency: ${t.latency.ms}ms${t.latency.ttftMs !== null ? ` (first token ${t.latency.ttftMs}ms)` : ""}`);
  } else {
    L.push(`  latency: n/a (${t.latency.reason === "logs_exporter_off" ? "OTEL logs exporter off" : "no matching log event"})`);
  }
  if (t.error !== null) {
    L.push("");
    L.push(c.red.bold(`Error: ${t.error.type}`));
    L.push(`  cause:     ${t.error.cause}`);
    L.push(`  next step: ${t.error.nextStep}`);
  }
  return L.join("\n") + "\n";
}

// ─── Command core (testable, no process side effects) ─────────────────────────

/** Open a DB connection only when a URL was given and a ping succeeds; otherwise null (JSONL only). */
async function openDb(url: string | undefined): Promise<{ db: EngineDb; client: ReturnType<typeof createDb>["client"] } | null> {
  if (url === undefined || url === "") return null;
  const { db, client } = createDb(url);
  try {
    await db.execute(sql`select 1`);
    return { db, client };
  } catch {
    await closeDb(client).catch(() => undefined);
    return null;
  }
}

export async function executeTimeline(
  sessionArg: string,
  opts: TimelineOptions,
  env: TimelineEnv = {},
): Promise<TimelineResult> {
  const fail = (msg: string, code = 1): TimelineResult => ({ stdout: "", stderr: `${msg}\n`, exitCode: code });

  if (opts.reason !== undefined && !(REASONS as readonly string[]).includes(opts.reason)) {
    return fail(`Invalid --reason "${opts.reason}". Expected one of: ${REASONS.join(", ")}`, 2);
  }
  if (opts.sort !== undefined && opts.sort !== "latency") {
    return fail(`Invalid --sort "${opts.sort}". Only "latency" is supported.`, 2);
  }
  if (opts.turn !== undefined && (!Number.isInteger(opts.turn) || opts.turn < 1)) {
    return fail("--turn must be a positive integer.", 2);
  }

  let sessionId = sessionArg;
  if (sessionArg === "latest") {
    const latest = await findLatestSessionId(env.projectsDir);
    if (latest === null) return fail("No Claude Code transcripts found under ~/.claude/projects.");
    sessionId = latest;
  }

  const conn = await openDb(env.databaseUrl);
  let tl: RunTimeline;
  let known = true;
  try {
    tl = await buildRunTimeline(conn === null ? null : conn.db, sessionId, {
      ...(env.projectsDir !== undefined ? { projectsDir: env.projectsDir } : {}),
      ...(env.proxyLogPath !== undefined && env.proxyLogPath !== "" ? { proxyLogPath: env.proxyLogPath } : {}),
      ...(env.now !== undefined ? { now: env.now } : {}),
    });
    // An id with no transcript and no DB record is "not found", not an empty session.
    if (tl.firstRun) known = await sessionExists(conn === null ? null : conn.db, sessionId, env.projectsDir);
  } catch (e) {
    if (e instanceof TranscriptReadError) return fail(san(e.message));
    throw e;
  } finally {
    if (conn !== null) await closeDb(conn.client).catch(() => undefined);
  }
  if (!known) return fail(`session ${san(sessionId)} not found`);
  const dbUsed = conn !== null;

  if (opts.json === true) {
    return { stdout: JSON.stringify(tl, null, 2) + "\n", stderr: "", exitCode: 0 };
  }

  const color = env.color === true;
  if (opts.turn !== undefined) {
    const t = tl.turns.find((x) => x.index === opts.turn);
    if (!t) {
      return fail(`Turn ${opts.turn} not found (session has ${tl.turns.length} turn${tl.turns.length === 1 ? "" : "s"}).`);
    }
    return { stdout: renderTurnDetail(tl, t, color), stderr: "", exitCode: 0 };
  }
  return { stdout: renderTimeline(tl, opts, color, dbUsed), stderr: "", exitCode: 0 };
}

export function colorEnabled(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  const nc = env["NO_COLOR"];
  if (nc !== undefined && nc !== "") return false;
  return isTTY;
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerTimelineCommand(program: Command): void {
  program
    .command("timeline")
    .description(
      "Per-turn timeline for a Claude Code session: answering model, routing reason, cost, cache hit, latency",
    )
    .argument("<sessionId>", 'Session id, or "latest" for the most recently modified transcript')
    .option("--turn <n>", "Show detail for one turn", (v: string) => {
      if (!/^\d+$/.test(v)) throw new InvalidArgumentError("--turn must be a positive integer (digits only).");
      return Number(v);
    })
    .option("--json", "Print the full RunTimeline as JSON (filters apply to text output only)")
    .option("--model <id>", "Only turns answered by this exact model id")
    .option("--errors", "Only turns with an error")
    .option("--reason <reason>", `Only turns with this routing reason (${REASONS.join("|")})`)
    .option("--sort <key>", 'Sort order; only "latency" (slowest first)')
    .action(async (sessionId: string, opts: TimelineOptions) => {
      const result = await executeTimeline(sessionId, opts, {
        proxyLogPath: resolveProxyLogPath() ?? "",
        databaseUrl: process.env["DATABASE_URL"] ?? "",
        color: colorEnabled(process.env, process.stdout.isTTY === true),
      });
      if (result.stdout !== "") process.stdout.write(result.stdout);
      if (result.stderr !== "") process.stderr.write(result.stderr);
      if (result.exitCode !== 0) process.exitCode = result.exitCode;
    });
}
