/**
 * turn-facts.ts — persistence for Run Explorer turn facts (plan B4, B4b, B6b).
 *
 * turn_facts holds MEASURED facts only (tokens, model, ids, timestamps, the
 * verbatim routing line). Cost, provider and routing reason are derived at read
 * time. Every write is an idempotent upsert on (session_id, message_id) with
 * "last line wins" semantics that are also safe against out-of-order replays:
 * the last-wins columns only change when the incoming ts_last is >= the stored
 * one, ts_first only moves earlier, ts_last only later (SC-20). routing_line is the
 * documented exception: COALESCE, see the ACKNOWLEDGED note below.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { turnFacts } from "../state/schema.js";
import { extractTurns, extractTurnsFromRecords, type ExtractedTurn, type ExtractResult } from "./extract-turns.js";

const CHUNK = 500;

/** Default bound for the startup backfill (days of transcript mtime). */
export const TURN_FACTS_BACKFILL_DAYS = 14;

function toDate(iso: string): Date | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Columns of the merge, each with the SQL expression that computes its new value on conflict. */
const GUARD = "excluded.ts_last >= turn_facts.ts_last"; // the incoming slice wins or ties
const lw = (col: string): string => `CASE WHEN ${GUARD} THEN excluded.${col} ELSE turn_facts.${col} END`;
const NEW_USAGE_TUPLE_DIFFERS =
  "(turn_facts.input_tok, turn_facts.cache_read_tok, turn_facts.cache_creation_tok, turn_facts.cache_write_5m_tok, turn_facts.cache_write_1h_tok, turn_facts.output_tok) IS DISTINCT FROM (excluded.input_tok, excluded.cache_read_tok, excluded.cache_creation_tok, excluded.cache_write_5m_tok, excluded.cache_write_1h_tok, excluded.output_tok)";

const MERGE: Record<string, string> = {
  request_id: `CASE WHEN ${GUARD} THEN COALESCE(excluded.request_id, turn_facts.request_id) ELSE COALESCE(turn_facts.request_id, excluded.request_id) END`,
  ts_first: "LEAST(turn_facts.ts_first, excluded.ts_first)",
  ts_last: "GREATEST(turn_facts.ts_last, excluded.ts_last)",
  model: lw("model"),
  // On a tie the main-file copy wins: the flag stays false if ANY copy is the main transcript (A16).
  is_sidechain:
    "CASE WHEN excluded.ts_last > turn_facts.ts_last THEN excluded.is_sidechain WHEN excluded.ts_last = turn_facts.ts_last THEN (turn_facts.is_sidechain AND excluded.is_sidechain) ELSE turn_facts.is_sidechain END",
  input_tok: lw("input_tok"),
  cache_read_tok: lw("cache_read_tok"),
  cache_creation_tok: lw("cache_creation_tok"),
  cache_write_5m_tok: lw("cache_write_5m_tok"),
  cache_write_1h_tok: lw("cache_write_1h_tok"),
  output_tok: lw("output_tok"),
  speed: lw("speed"),
  // ACKNOWLEDGED (owner/lead decision): routing_line uses COALESCE(excluded, stored) on purpose. A watcher
  // slice that holds only a tool_use block carries no text, so last-writer-wins would wipe a valid trace.
  // Consequence: the DB path may keep a trace line that a fresh parse of the full transcript would clear
  // when a later text block has none.
  routing_line: "COALESCE(excluded.routing_line, turn_facts.routing_line)",
  // Sticky, and only ever raised by a slice that wins or ties the ts_last guard: a stale out-of-order
  // slice never flips it (A12).
  usage_disagree: `turn_facts.usage_disagree OR (${GUARD} AND (excluded.usage_disagree OR ${NEW_USAGE_TUPLE_DIFFERS}))`,
};

const CAMEL: Record<string, keyof typeof turnFacts.$inferInsert> = {
  request_id: "requestId",
  ts_first: "tsFirst",
  ts_last: "tsLast",
  model: "model",
  is_sidechain: "isSidechain",
  input_tok: "inputTok",
  cache_read_tok: "cacheReadTok",
  cache_creation_tok: "cacheCreationTok",
  cache_write_5m_tok: "cacheWrite5mTok",
  cache_write_1h_tok: "cacheWrite1hTok",
  output_tok: "outputTok",
  speed: "speed",
  routing_line: "routingLine",
  usage_disagree: "usageDisagree",
};

/** Unchanged rows are not rewritten (A14): update only when some merged value differs from the stored one. */
const CHANGED = Object.entries(MERGE)
  .map(([col, expr]) => `(${expr}) IS DISTINCT FROM turn_facts.${col}`)
  .join(" OR ");

function mergeSet(): Record<string, ReturnType<typeof sql.raw>> {
  const set: Record<string, ReturnType<typeof sql.raw>> = { ingestedAt: sql.raw("now()") };
  for (const [col, expr] of Object.entries(MERGE)) set[CAMEL[col]!] = sql.raw(expr);
  return set;
}

function pgCode(e: unknown): string | null {
  const o = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const c = o?.code ?? o?.cause?.code;
  return typeof c === "string" ? c : null;
}

/**
 * Upsert turns for one session. Rows are sorted by message_id so concurrent upserts take their row
 * locks in the same order (A9), and a single `deadlock detected` is retried once. Returns the number
 * of rows submitted (after dedupe and timestamp validation).
 */
export async function upsertTurnFacts(
  db: EngineDb,
  sessionId: string,
  turns: readonly ExtractedTurn[],
): Promise<number> {
  const byId = new Map<string, ExtractedTurn>();
  for (const t of turns) {
    const prev = byId.get(t.messageId);
    if (prev === undefined) byId.set(t.messageId, t);
    else if (t.tsLast > prev.tsLast) byId.set(t.messageId, t);
    else if (t.tsLast === prev.tsLast && prev.isSidechain && !t.isSidechain) byId.set(t.messageId, t); // main wins ties (A16)
  }
  type Row = typeof turnFacts.$inferInsert;
  const rows: Row[] = [];
  for (const t of byId.values()) {
    const first = toDate(t.tsFirst);
    const last = toDate(t.tsLast);
    if (first === null || last === null) continue;
    rows.push({
      sessionId,
      messageId: t.messageId,
      requestId: t.requestId,
      tsFirst: first,
      tsLast: last,
      model: t.model,
      isSidechain: t.isSidechain,
      inputTok: t.input,
      cacheReadTok: t.cacheReadMissing ? null : t.cacheRead,
      cacheCreationTok: t.cacheCreationMissing ? null : t.cacheCreation,
      cacheWrite5mTok: t.cacheWrite5m,
      cacheWrite1hTok: t.cacheWrite1h,
      outputTok: t.output,
      speed: t.speed,
      usageDisagree: t.usageDisagree,
      routingLine: t.routingLine,
    });
  }
  rows.sort((a, b) => (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0));
  const run = async (): Promise<void> => {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await db
        .insert(turnFacts)
        .values(rows.slice(i, i + CHUNK))
        .onConflictDoUpdate({
          target: [turnFacts.sessionId, turnFacts.messageId],
          set: mergeSet(),
          setWhere: sql.raw(CHANGED),
        });
    }
  };
  try {
    await run();
  } catch (e) {
    if (pgCode(e) !== "40P01") throw e;
    await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 50)));
    await run(); // one retry; a persistent failure propagates to the caller
  }
  return rows.length;
}

/** B4: persist the turns found in one watcher slice of parsed JSONL records. */
export async function ingestRecords(
  db: EngineDb,
  sessionId: string,
  records: readonly unknown[],
): Promise<number> {
  const r: ExtractResult = extractTurnsFromRecords(records);
  return upsertTurnFacts(db, sessionId, r.turns);
}

/** The session id recorded inside a transcript (first record carrying one), else null. */
export function sessionIdOfTranscript(text: string): string | null {
  for (const line of text.split("\n")) {
    if (!line.includes('"sessionId"')) continue;
    try {
      const d = JSON.parse(line) as { sessionId?: unknown };
      if (typeof d.sessionId === "string" && d.sessionId !== "") return d.sessionId;
    } catch {
      continue;
    }
  }
  return null;
}

/** Persist every turn of a whole transcript text under `sessionId`. */
export async function ingestTranscriptText(db: EngineDb, sessionId: string, text: string): Promise<number> {
  return upsertTurnFacts(db, sessionId, extractTurns(text).turns);
}

export interface SessionFactsState {
  count: number;
  lastIngestedAt: Date | null;
}

export async function turnFactsState(db: EngineDb, sessionId: string): Promise<SessionFactsState> {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      last: sql<Date | null>`max(${turnFacts.ingestedAt})`,
    })
    .from(turnFacts)
    .where(eq(turnFacts.sessionId, sessionId));
  return { count: row ? row.count : 0, lastIngestedAt: row && row.last ? new Date(row.last) : null };
}

type TurnFactDbRow = typeof turnFacts.$inferSelect;

function factRowToTurn(r: TurnFactDbRow): ExtractedTurn {
  return {
    messageId: r.messageId,
    requestId: r.requestId,
    tsFirst: r.tsFirst.toISOString(),
    tsLast: r.tsLast.toISOString(),
    model: r.model,
    isSidechain: r.isSidechain,
    input: r.inputTok,
    // NULL column = the usage field was missing: numeric 0 here, flagged below (priced na, never 0).
    cacheRead: r.cacheReadTok === null ? 0 : r.cacheReadTok,
    cacheCreation: r.cacheCreationTok === null ? 0 : r.cacheCreationTok,
    cacheWrite5m: r.cacheWrite5mTok,
    cacheWrite1h: r.cacheWrite1hTok,
    output: r.outputTok,
    cacheCreationMissing: r.cacheCreationTok === null,
    cacheReadMissing: r.cacheReadTok === null,
    speed: r.speed,
    routingLine: r.routingLine,
    usageDisagree: r.usageDisagree,
  };
}

/** Persisted turns for a session in transcript order, as extractor shapes (lossless: speed and missing-field flags are stored). */
export async function loadTurnFacts(db: EngineDb, sessionId: string): Promise<ExtractedTurn[]> {
  const rows = await db
    .select()
    .from(turnFacts)
    .where(eq(turnFacts.sessionId, sessionId))
    .orderBy(asc(turnFacts.tsFirst), asc(turnFacts.id));
  return rows.map(factRowToTurn);
}

/** loadTurnFacts for many sessions in one query per chunk; sessions without facts are absent from the map. */
export async function loadTurnFactsForSessions(db: EngineDb, sessionIds: readonly string[]): Promise<Map<string, ExtractedTurn[]>> {
  const out = new Map<string, ExtractedTurn[]>();
  const ids = [...new Set(sessionIds)];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db
      .select()
      .from(turnFacts)
      .where(inArray(turnFacts.sessionId, ids.slice(i, i + CHUNK)))
      .orderBy(asc(turnFacts.tsFirst), asc(turnFacts.id));
    for (const r of rows) {
      const list = out.get(r.sessionId) ?? [];
      list.push(factRowToTurn(r));
      out.set(r.sessionId, list);
    }
  }
  return out;
}

export interface IngestFile {
  path: string;
  mtimeMs: number;
  size: number;
  turns: readonly ExtractedTurn[];
}

/** (session, file) -> "mtime:size" of the last successful ingest in this process. */
const ingestMemo = new Map<string, string>();
const memoKey = (sessionId: string, path: string): string => `${sessionId}\u0000${path}`;

export function clearIngestMemo(sessionId?: string): void {
  if (sessionId === undefined) ingestMemo.clear();
  else for (const k of [...ingestMemo.keys()]) if (k.startsWith(`${sessionId}\u0000`)) ingestMemo.delete(k);
}

export interface IngestOutcome {
  /** Rows submitted to the database. */
  rows: number;
  /** Set when a write failed even after the deadlock retry; the caller must surface it, not hide it. */
  error: string | null;
}

const FRESH_CHUNK = 1000;

/**
 * Is a transcript file already fully reflected in turn_facts? Compares, for the file's own message ids,
 * the stored row count and the stored max(ts_last) with the extract (red-team A8). Independent of any
 * clock: neither file mtimes nor the database clock take part.
 */
async function fileIsFresh(db: EngineDb, sessionId: string, turns: readonly ExtractedTurn[]): Promise<boolean> {
  const ids: string[] = [];
  let maxMs = -Infinity;
  for (const t of turns) {
    const ms = Date.parse(t.tsLast);
    if (Number.isNaN(ms) || Number.isNaN(Date.parse(t.tsFirst))) continue; // never stored: invalid timestamp
    ids.push(t.messageId);
    if (ms > maxMs) maxMs = ms;
  }
  if (ids.length === 0) return true;
  let stored = 0;
  let storedMax = -Infinity;
  for (let i = 0; i < ids.length; i += FRESH_CHUNK) {
    const [r] = await db
      .select({ c: sql<number>`count(*)::int`, m: sql<Date | null>`max(${turnFacts.tsLast})` })
      .from(turnFacts)
      .where(and(eq(turnFacts.sessionId, sessionId), inArray(turnFacts.messageId, ids.slice(i, i + FRESH_CHUNK))));
    stored += r ? r.c : 0;
    if (r && r.m !== null) storedMax = Math.max(storedMax, new Date(r.m).getTime());
  }
  return stored === ids.length && storedMax >= maxMs;
}

/**
 * B4b on-demand ingest. Per file, ingests only when that file's (mtime, size) differs from the last
 * ingest this process made AND the stored facts do not already cover it (count and max ts_last of the
 * file's ids); a refresh where nothing changed does no database work at all (red-team ATTACK-7).
 * Concurrent callers are safe: the upsert is idempotent on (session_id, message_id), row-locks in a
 * fixed order and retries a deadlock once. Never throws: a persistent failure comes back as `error`
 * (and the caller falls back to the transcript and says so).
 */
export async function ingestSessionOnDemand(
  db: EngineDb,
  sessionId: string,
  files: readonly IngestFile[],
): Promise<IngestOutcome> {
  let rows = 0;
  for (const f of files) {
    const key = memoKey(sessionId, f.path);
    const sig = `${f.mtimeMs}:${f.size}`;
    if (ingestMemo.get(key) === sig) continue;
    try {
      if (!(await fileIsFresh(db, sessionId, f.turns))) rows += await upsertTurnFacts(db, sessionId, f.turns);
      ingestMemo.set(key, sig);
    } catch (e) {
      return { rows, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { rows, error: null };
}

async function* walk(root: string, depth: number): AsyncGenerator<string> {
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(root, name);
    let st;
    try {
      st = await fs.stat(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (depth > 0) yield* walk(full, depth - 1);
    } else if (st.isFile() && name.endsWith(".jsonl")) {
      yield full;
    }
  }
}

/**
 * Startup backfill: ingest transcripts under `rootDir` modified within the last
 * `days` days. Idempotent. Files whose records carry no sessionId are skipped.
 */
export async function backfillTurnFacts(
  db: EngineDb,
  rootDir: string,
  days: number,
  log: (msg: string) => void,
  now: Date = new Date(),
): Promise<{ files: number; rows: number }> {
  const cutoff = now.getTime() - days * 86_400_000;
  let files = 0;
  let rows = 0;
  try {
    for await (const f of walk(rootDir, 4)) {
      try {
        const st = await fs.stat(f);
        if (st.mtimeMs < cutoff) continue;
        const text = await fs.readFile(f, "utf8");
        const sid = sessionIdOfTranscript(text);
        if (sid === null) continue;
        rows += await ingestTranscriptText(db, sid, text);
        files += 1;
      } catch (err) {
        log(`[turn-facts] backfill failed for ${f}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (files > 0) log(`[turn-facts] backfill: ${files} file(s), ${rows} turn(s) (last ${days}d)`);
  } catch (err) {
    log(`[turn-facts] backfill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { files, rows };
}
