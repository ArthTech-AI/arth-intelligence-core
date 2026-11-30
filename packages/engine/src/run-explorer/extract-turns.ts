/**
 * extract-turns.ts — pure transcript -> turn facts (plan B3).
 *
 * Grain is the assistant `message.id`. Claude Code writes one JSONL line per
 * content block, so one id appears on several lines; the LAST line wins for
 * usage/model/requestId/isSidechain (identical `usage` on every line in
 * observed transcripts; when lines disagree the id is counted in
 * `usageDisagreements`). tsFirst is the first line's timestamp, tsLast the
 * last line's.
 *
 * Unknown shapes are reported, never silently dropped: see `unrecognized`
 * (invalid JSON lines that look like assistant lines are flagged as possible
 * missing turns). Missing cache token fields keep the turn and are flagged so
 * pricing can mark that component `na` (never 0). No prompt/response bodies
 * are kept — only the verbatim routing line.
 */

export const ROUTING_PREFIX = "\u{1F500} Routing:";
export const SYNTHETIC_MODEL = "<synthetic>";

export interface ExtractedTurn {
  messageId: string;
  requestId: string | null;
  tsFirst: string;
  tsLast: string;
  model: string;
  isSidechain: boolean;
  input: number;
  cacheRead: number;
  cacheCreation: number;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  output: number;
  /** usage.cache_creation_input_tokens was absent (cacheCreation is then 0 in this record, not measured). */
  cacheCreationMissing: boolean;
  /** usage.cache_read_input_tokens was absent (cacheRead is then 0 in this record, not measured). */
  cacheReadMissing: boolean;
  /** usage.speed verbatim ("standard" | "fast" | ...); null when absent. */
  speed: string | null;
  routingLine: string | null;
  /** Duplicate lines of this message.id disagreed on token usage (the last line still wins). */
  usageDisagree: boolean;
}

export type UnrecognizedReason =
  | "invalid_json"
  | "not_an_object"
  | "missing_message"
  | "missing_message_id"
  | "missing_model"
  | "missing_usage"
  | "invalid_usage"
  | "missing_timestamp";

export interface UnrecognizedLine {
  /** 1-based line number in the file. */
  line: number;
  reason: UnrecognizedReason;
  /** True when the line is, or textually looks like, an assistant line (a possible missing turn). */
  assistant: boolean;
}

export interface ExtractResult {
  turns: ExtractedTurn[];
  unrecognized: UnrecognizedLine[];
  /** Assistant lines with model "<synthetic>" (CC-inserted, no real API call). */
  syntheticSkipped: number;
  /** Lines flagged isApiErrorMessage, or synthetic assistant lines (counted once). */
  apiErrorLines: number;
  /** message.ids whose duplicate lines disagree on token usage. */
  usageDisagreements: number;
  /** Lines whose parentUuid is non-null and not the uuid of any line in this file. */
  chainBreaks: number;
  /** Every `uuid` / non-null `parentUuid` seen, so callers can count breaks across a session's files. */
  uuids: string[];
  parents: string[];
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

function isObj(v: Json | undefined): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isCount(v: Json | undefined): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

const ASSISTANT_LOOKING = /"type"\s*:\s*"assistant"/;

/**
 * Routing line of one record: only from its LAST text block, the last line of
 * that block starting with the literal prefix, and only when it is the trace
 * as the toolkit emits it at the end of a response: followed by nothing, or by
 * one indented "Why:" line. A quoted example in the middle of prose is not a
 * trace. Remaining risk (documented): an assistant that ends a response by
 * quoting the format would still be read as the trace; the CLI labels the
 * line "as written by the assistant".
 */
function routingOfRecord(content: Json | undefined): { hasText: boolean; line: string | null } {
  if (!Array.isArray(content)) return { hasText: false, line: null };
  let last: string | null = null;
  for (const block of content) {
    if (isObj(block) && block["type"] === "text" && typeof block["text"] === "string") last = block["text"];
  }
  if (last === null) return { hasText: false, line: null };
  const lines = last.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  let idx = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith(ROUTING_PREFIX)) idx = i;
  if (idx < 0) return { hasText: true, line: null };
  const after = lines.slice(idx + 1);
  const endsLikeTrace = after.length === 0 || (after.length === 1 && /^\s+Why:/.test(after[0]!));
  return { hasText: true, line: endsLikeTrace ? lines[idx]! : null };
}

type Rec = { line: number; ok: true; value: Json } | { line: number; ok: false; looksAssistant: boolean };

export function extractTurns(text: string): ExtractResult {
  const recs: Rec[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const body = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (body.trim() === "") continue;
    try {
      recs.push({ line: i + 1, ok: true, value: JSON.parse(body) as Json });
    } catch {
      recs.push({ line: i + 1, ok: false, looksAssistant: ASSISTANT_LOOKING.test(body) });
    }
  }
  return extractFromRecs(recs);
}

/** Same extraction over already-parsed records (the watcher's slice). Line number = index + 1. */
export function extractTurnsFromRecords(records: readonly unknown[]): ExtractResult {
  return extractFromRecs(records.map((value, i) => ({ line: i + 1, ok: true as const, value: value as Json })));
}

function sig(t: ExtractedTurn): string {
  return [t.input, t.cacheRead, t.cacheCreation, t.cacheWrite5m, t.cacheWrite1h, t.output].join("|");
}

function extractFromRecs(recs: readonly Rec[]): ExtractResult {
  const byId = new Map<string, ExtractedTurn>();
  const order: string[] = [];
  const disagree = new Set<string>();
  const unrecognized: UnrecognizedLine[] = [];
  let syntheticSkipped = 0;
  let apiErrorLines = 0;
  const uuids: string[] = [];
  const parents: string[] = [];
  const uuidSet = new Set<string>();

  for (const rec of recs) {
    const lineNo = rec.line;
    if (!rec.ok) {
      unrecognized.push({ line: lineNo, reason: "invalid_json", assistant: rec.looksAssistant });
      continue;
    }
    const d = rec.value;
    if (!isObj(d)) {
      unrecognized.push({
        line: lineNo,
        reason: "not_an_object",
        assistant: ASSISTANT_LOOKING.test(JSON.stringify(d)),
      });
      continue;
    }
    if (typeof d["uuid"] === "string") {
      uuids.push(d["uuid"]);
      uuidSet.add(d["uuid"]);
    }
    if (typeof d["parentUuid"] === "string") parents.push(d["parentUuid"]);

    if (d["type"] !== "assistant") continue;

    const flaggedError = d["isApiErrorMessage"] === true;
    if (flaggedError) apiErrorLines++;

    const bad = (reason: UnrecognizedReason): void => {
      unrecognized.push({ line: lineNo, reason, assistant: true });
    };

    const msg = d["message"];
    if (!isObj(msg)) {
      bad("missing_message");
      continue;
    }
    const id = msg["id"];
    if (typeof id !== "string" || id === "") {
      bad("missing_message_id");
      continue;
    }
    const model = msg["model"];
    if (typeof model !== "string" || model === "") {
      bad("missing_model");
      continue;
    }
    if (model === SYNTHETIC_MODEL) {
      syntheticSkipped++;
      if (!flaggedError) apiErrorLines++;
      continue;
    }
    const usage = msg["usage"];
    if (!isObj(usage)) {
      bad("missing_usage");
      continue;
    }
    const inTok = usage["input_tokens"];
    const outTok = usage["output_tokens"];
    const crTok = usage["cache_read_input_tokens"];
    const ccTok = usage["cache_creation_input_tokens"];
    const crMissing = crTok === undefined;
    const ccMissing = ccTok === undefined;
    if (
      !isCount(inTok) ||
      !isCount(outTok) ||
      !(crMissing || isCount(crTok)) ||
      !(ccMissing || isCount(ccTok))
    ) {
      bad("invalid_usage");
      continue;
    }
    const ts = d["timestamp"];
    if (typeof ts !== "string" || ts === "") {
      bad("missing_timestamp");
      continue;
    }

    let w5m: number | null = null;
    let w1h: number | null = null;
    const split = usage["cache_creation"];
    if (isObj(split) && isCount(split["ephemeral_5m_input_tokens"]) && isCount(split["ephemeral_1h_input_tokens"])) {
      w5m = split["ephemeral_5m_input_tokens"];
      w1h = split["ephemeral_1h_input_tokens"];
    }

    const rec2 = routingOfRecord(msg["content"]);
    const prev = byId.get(id);
    const turn: ExtractedTurn = {
      messageId: id,
      requestId: typeof d["requestId"] === "string" ? d["requestId"] : null,
      tsFirst: prev ? prev.tsFirst : ts,
      tsLast: ts,
      model,
      isSidechain: d["isSidechain"] === true,
      input: inTok,
      cacheRead: crMissing ? 0 : (crTok as number),
      cacheCreation: ccMissing ? 0 : (ccTok as number),
      cacheWrite5m: w5m,
      cacheWrite1h: w1h,
      output: outTok,
      cacheCreationMissing: ccMissing,
      cacheReadMissing: crMissing,
      speed: typeof usage["speed"] === "string" ? usage["speed"] : null,
      routingLine: rec2.hasText ? rec2.line : prev ? prev.routingLine : null,
      usageDisagree: prev ? prev.usageDisagree : false,
    };
    if (prev) {
      if (sig(prev) !== sig(turn)) {
        disagree.add(id);
        turn.usageDisagree = true;
      }
    } else {
      order.push(id);
    }
    byId.set(id, turn);
  }

  let chainBreaks = 0;
  for (const p of parents) if (!uuidSet.has(p)) chainBreaks++;

  return {
    turns: order.map((id) => byId.get(id)!),
    unrecognized,
    syntheticSkipped,
    apiErrorLines,
    usageDisagreements: disagree.size,
    chainBreaks,
    uuids,
    parents,
  };
}

/** Parent references across ALL files of a session that match no uuid in any of them. */
export function countChainBreaks(results: readonly Pick<ExtractResult, "uuids" | "parents">[]): number {
  const all = new Set<string>();
  for (const r of results) for (const u of r.uuids) all.add(u);
  let n = 0;
  for (const r of results) for (const p of r.parents) if (!all.has(p)) n++;
  return n;
}

/** Canonical (sorted-key) JSON used for the byte-diff against the Python oracle. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) out[k] = sortKeys(o[k]);
    return out;
  }
  return v;
}
