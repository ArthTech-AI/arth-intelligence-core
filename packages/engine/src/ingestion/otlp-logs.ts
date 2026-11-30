/**
 * otlp-logs.ts — OTLP/JSON logs ingest for the Run Explorer (plan B9).
 *
 * Claude Code exports event LOGS (`api_request`, `api_error`, `api_retries_exhausted`,
 * `user_prompt`, `tool_result`, ...). Only the first three are stored: they are what
 * per-turn latency, TTFT and error cause need. Everything else is counted as skipped
 * and never persisted.
 *
 * Privacy (binding): only an ALLOWLIST of metadata attributes is stored. Prompts,
 * responses, tool names/inputs and user ids are never persisted; any attribute not on
 * the allowlist is dropped (default deny). `error` (the provider message) is stored in
 * its own column, control characters stripped, truncated to 500 chars.
 *
 * Idempotent: the unique index (COALESCE(session_id,''), event_name,
 * COALESCE(event_seq,-1), ts) makes a retransmitted batch a no-op.
 *
 * Encoding: OTLP/JSON only (what T0 captures 1-5 show). Protobuf logs are rejected by
 * the route with 415, never silently accepted.
 */
import type { EngineDb } from "../state/db.js";
import { otelLogEvents } from "../state/schema.js";

export const STORED_EVENTS = ["api_request", "api_error", "api_retries_exhausted"] as const;
export const ERROR_MAX_CHARS = 500;
const CHUNK = 500;

/** The only attribute keys kept in `attributes`. */
export const ATTRIBUTE_ALLOWLIST: readonly string[] = [
  "session.id",
  "prompt.id",
  "event.name",
  "event.timestamp",
  "event.sequence",
  "anthropic.provider",
  "anthropic.custom_base_url",
  "model",
  "request_id",
  "status_code",
  "attempt",
  "total_attempts",
  "total_retry_duration_ms",
  "duration_ms",
  "ttft_ms",
  "speed",
  "query_source",
  "effort",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "cache_creation_5m_tokens",
  "cache_creation_1h_tokens",
  "cost_usd",
  "cost_usd_micros",
  "arth.experiment",
];

export class OtlpLogsShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OtlpLogsShapeError";
  }
}

/** OTEL reports "normal" where transcripts say "standard". */
export function normalizeSpeed(speed: string): string {
  return speed === "normal" ? "standard" : speed;
}

type Scalar = string | number | boolean;
interface AnyValue {
  stringValue?: unknown;
  intValue?: unknown;
  doubleValue?: unknown;
  boolValue?: unknown;
}
interface KeyValue {
  key?: unknown;
  value?: AnyValue;
}

function decode(v: AnyValue | undefined): Scalar | null {
  if (v === undefined || v === null || typeof v !== "object") return null;
  if (typeof v.stringValue === "string") return v.stringValue;
  if (typeof v.intValue === "number" && Number.isFinite(v.intValue)) return v.intValue;
  if (typeof v.intValue === "string" && /^-?\d+$/.test(v.intValue)) return Number(v.intValue);
  if (typeof v.doubleValue === "number" && Number.isFinite(v.doubleValue)) return v.doubleValue;
  if (typeof v.boolValue === "boolean") return v.boolValue;
  return null; // arrays, kvlists, bytes: not decoded
}

function attrMap(list: unknown): Map<string, Scalar> {
  const m = new Map<string, Scalar>();
  if (!Array.isArray(list)) return m;
  for (const kv of list as KeyValue[]) {
    if (kv && typeof kv.key === "string") {
      const v = decode(kv.value);
      if (v !== null) m.set(kv.key, v);
    }
  }
  return m;
}

const INT32_MAX = 2147483647;

function asStr(v: Scalar | undefined): string | null {
  return typeof v === "string" && v !== "" && v.length <= 128 ? v : null;
}

/** A safe integer (so it round-trips through JSON and fits int64), or null. Strings are accepted when plain digits. */
function asInt(v: Scalar | undefined): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) ? v : null;
  if (typeof v === "string" && /^-?\d{1,16}$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Non-negative safe integer (durations, counts, sequence numbers). */
function asCount(v: Scalar | undefined): number | null {
  const n = asInt(v);
  return n !== null && n >= 0 ? n : null;
}

/** Non-negative integer that fits an int4 column (status_code, attempt). */
function asCount32(v: Scalar | undefined): number | null {
  const n = asCount(v);
  return n !== null && n <= INT32_MAX ? n : null;
}

/** NUL characters and lone surrogates make PostgreSQL reject the value (text / jsonb); remove them. */
// eslint-disable-next-line no-control-regex
const NUL = /\u0000/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function stripBad(s: string): string {
  return s.replace(NUL, "").replace(LONE_SURROGATE, "");
}

// Allowlisted string attributes are IDENTIFIERS, never free text: a fixed alphabet and a length cap, and a
// value that does not fit is DROPPED (not truncated), so a prompt-sized string cannot ride in through an
// allowed key (red-team Phase 4 ATTACK-2).
// Caps (lead ruling): session.id / prompt.id / request_id over 128 -> null; model over 256 -> truncated
// with an ellipsis; arth.experiment over 512 -> null; every other allowlisted string is capped at 256
// (and, being a token, tighter than that: 32).
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9._:-]{1,32}$/;
const MODEL_ALPHABET = /^[A-Za-z0-9._:/@+-]+$/;
const MODEL_MAX = 256;
const EXPERIMENT_RE = /^[A-Za-z0-9._:/@+-]{1,512}$/;

function strMatching(v: Scalar | undefined, re: RegExp, onReject?: () => void): string | null {
  if (typeof v !== "string") return null;
  const s = stripBad(v);
  if (re.test(s)) return s;
  onReject?.(); // present but unusable (too long, wrong alphabet): counted as a rejected field
  return null;
}

/** A model id: identifier alphabet only; over MODEL_MAX it is truncated and marked with an ellipsis. */
function modelOf(v: Scalar | undefined, onReject?: () => void): string | null {
  if (typeof v !== "string") return null;
  const s = stripBad(v);
  if (!MODEL_ALPHABET.test(s)) {
    onReject?.();
    return null;
  }
  return s.length > MODEL_MAX ? s.slice(0, MODEL_MAX - 1) + "\u2026" : s;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

export function cleanError(v: Scalar | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = stripBad(v).replace(CONTROL, " ").trim();
  if (s === "") return null;
  return s.length > ERROR_MAX_CHARS ? stripBad(s.slice(0, ERROR_MAX_CHARS)) : s;
}

const TS_MIN = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;

/** A time is sane between 2000-01-01 and now + 1 day. */
function tsOf(attrs: Map<string, Scalar>, timeUnixNano: unknown, nowMs: number): Date | null {
  const max = nowMs + DAY_MS;
  const ok = (ms: number): boolean => Number.isFinite(ms) && ms >= TS_MIN && ms <= max;
  const iso = attrs.get("event.timestamp");
  if (typeof iso === "string" && iso.length <= 40) {
    const d = new Date(iso);
    if (ok(d.getTime())) return d;
  }
  if (typeof timeUnixNano === "string" && /^\d{1,25}$/.test(timeUnixNano)) {
    const ms = BigInt(timeUnixNano) / 1_000_000n;
    if (ms <= BigInt(max) && ok(Number(ms))) return new Date(Number(ms));
  }
  return null;
}

export type LogRow = typeof otelLogEvents.$inferInsert;

export interface NormalizedLogs {
  rows: LogRow[];
  /** Log records seen. */
  received: number;
  /** Allowlisted fields that were present but unusable (too long / wrong alphabet) and stored as null. */
  rejectedFields: number;
  /** Records not stored: other event types, or no usable timestamp. */
  skipped: number;
}

/** Pure: OTLP/JSON logs body -> rows to store. Throws OtlpLogsShapeError for a body that is not OTLP logs. */
export function normalizeOtlpLogs(payload: unknown, opts: { now?: number } = {}): NormalizedLogs {
  const nowMs = opts.now !== undefined ? opts.now : Date.now();
  let rejectedFields = 0;
  const rej = (): void => {
    rejectedFields++;
  };
  if (typeof payload !== "object" || payload === null || !Array.isArray((payload as { resourceLogs?: unknown }).resourceLogs)) {
    throw new OtlpLogsShapeError("Missing resourceLogs array");
  }
  const rows: LogRow[] = [];
  let received = 0;
  let skipped = 0;
  for (const rl of (payload as { resourceLogs: unknown[] }).resourceLogs) {
    const res = rl as { resource?: { attributes?: unknown }; scopeLogs?: unknown };
    const resAttrs = attrMap(res?.resource?.attributes);
    if (!Array.isArray(res?.scopeLogs)) continue;
    for (const sl of res.scopeLogs as { logRecords?: unknown }[]) {
      if (!Array.isArray(sl?.logRecords)) continue;
      for (const lr of sl.logRecords as { attributes?: unknown; body?: AnyValue; timeUnixNano?: unknown }[]) {
        received++;
        const a = attrMap(lr?.attributes);
        let name = asStr(a.get("event.name"));
        if (name === null) {
          const body = decode(lr?.body);
          if (typeof body === "string") name = body.startsWith("claude_code.") ? body.slice("claude_code.".length) : body;
        }
        if (name === null || !(STORED_EVENTS as readonly string[]).includes(name)) {
          skipped++;
          continue;
        }
        const ts = tsOf(a, lr?.timeUnixNano, nowMs);
        if (ts === null) {
          skipped++;
          continue;
        }
        // arth.experiment: the record attribute, else the resource attribute.
        if (!a.has("arth.experiment") && resAttrs.has("arth.experiment")) a.set("arth.experiment", resAttrs.get("arth.experiment")!);
        const isRetries = name === "api_retries_exhausted";
        const sessionId = strMatching(a.get("session.id"), ID_RE, rej);
        const promptId = strMatching(a.get("prompt.id"), ID_RE, rej);
        const requestId = strMatching(a.get("request_id"), ID_RE, rej);
        const model = modelOf(a.get("model"), rej);
        const speedRaw = strMatching(a.get("speed"), TOKEN_RE, rej);
        const speed = speedRaw === null ? null : normalizeSpeed(speedRaw);
        const experiment = strMatching(a.get("arth.experiment"), EXPERIMENT_RE, rej);
        // Durations: negative -> null (asCount); a first token later than the whole request is impossible,
        // so ttft is dropped and the duration kept.
        const durRaw = asCount(a.get(isRetries ? "total_retry_duration_ms" : "duration_ms"));
        const ttftRaw = asCount(a.get("ttft_ms"));
        const ttft = ttftRaw !== null && durRaw !== null && ttftRaw > durRaw ? null : ttftRaw;
        const attributes: Record<string, unknown> = {};
        const put = (k: string, v: unknown): void => {
          if (v !== null && v !== undefined) attributes[k] = v;
        };
        put("session.id", sessionId);
        put("prompt.id", promptId);
        put("event.name", name);
        put("event.timestamp", ts.toISOString());
        put("event.sequence", asCount(a.get("event.sequence")));
        put("anthropic.provider", strMatching(a.get("anthropic.provider"), TOKEN_RE, rej));
        put("anthropic.custom_base_url", typeof a.get("anthropic.custom_base_url") === "boolean" ? a.get("anthropic.custom_base_url") : null);
        put("model", model);
        put("request_id", requestId);
        put("status_code", asCount32(a.get("status_code")));
        put("attempt", asCount32(a.get("attempt")));
        put("total_attempts", asCount32(a.get("total_attempts")));
        put("total_retry_duration_ms", asCount(a.get("total_retry_duration_ms")));
        put("duration_ms", isRetries ? asCount(a.get("duration_ms")) : durRaw);
        put("ttft_ms", ttft);
        put("speed", speed);
        put("query_source", strMatching(a.get("query_source"), TOKEN_RE, rej));
        put("effort", strMatching(a.get("effort"), TOKEN_RE, rej));
        for (const k of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "cache_creation_5m_tokens", "cache_creation_1h_tokens", "cost_usd_micros"]) {
          put(k, asCount(a.get(k)));
        }
        const cost = a.get("cost_usd");
        put("cost_usd", typeof cost === "number" && Number.isFinite(cost) && cost >= 0 && cost < 1e9 ? cost : null);
        put("arth.experiment", experiment);
        rows.push({
          sessionId,
          promptId,
          requestId,
          eventName: name,
          eventSeq: asCount(a.get("event.sequence")),
          ts,
          model,
          statusCode: asCount32(a.get("status_code")),
          durationMs: durRaw,
          ttftMs: ttft,
          attempt: asCount32(a.get(isRetries ? "total_attempts" : "attempt")),
          error: cleanError(a.get("error")),
          attributes,
        });
      }
    }
  }
  return { rows, received, skipped, rejectedFields };
}

export interface IngestLogsResult {
  received: number;
  stored: number;
  /** Rows already present (retransmitted batch). */
  duplicates: number;
  skipped: number;
  /** Fields dropped for length or alphabet (the record itself is still stored). */
  rejectedFields: number;
  /** Rows the database refused even on their own (a bad row never costs its neighbours). */
  rejected: number;
}

/**
 * Persist OTLP/JSON logs. Idempotent. Throws OtlpLogsShapeError for a non-OTLP body.
 * A chunk that the database refuses is retried row by row, so one bad row loses only itself
 * (counted in `rejected`). If EVERY row fails the failure is not about the data (connection,
 * missing table) and the first error is re-thrown, so the route answers 500 and the exporter retries.
 */
export async function ingestOtlpLogs(db: EngineDb, payload: unknown): Promise<IngestLogsResult> {
  const { rows, received, skipped, rejectedFields } = normalizeOtlpLogs(payload);
  let stored = 0;
  let rejected = 0;
  let firstError: unknown = null;
  const insert = async (batch: LogRow[]): Promise<number> =>
    (
      await db
        .insert(otelLogEvents)
        .values(batch)
        // No conflict target: the dedupe index is an expression index, and DO NOTHING works for any unique violation.
        .onConflictDoNothing()
        .returning({ id: otelLogEvents.id })
    ).length;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    try {
      stored += await insert(chunk);
    } catch (chunkError) {
      firstError = firstError ?? chunkError;
      for (const row of chunk) {
        try {
          stored += await insert([row]);
        } catch (rowError) {
          firstError = firstError ?? rowError;
          rejected++;
        }
      }
    }
  }
  if (rows.length > 0 && rejected === rows.length) throw firstError;
  return { received, stored, duplicates: rows.length - stored - rejected, skipped, rejectedFields, rejected };
}
