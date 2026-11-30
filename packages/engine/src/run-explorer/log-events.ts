/**
 * log-events.ts — join OTEL log events to turns (plan B10).
 *
 * Latency and TTFT come from `api_request` events, errors from `api_error` /
 * `api_retries_exhausted`. The join key is `request_id` (Tier 1 only: an exact
 * match, never a time window), because OTEL and the transcript both carry the
 * same request id (T0 captures 3/5). Anything that cannot be joined is shown as
 * such, never guessed.
 */
import { asc, eq } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { otelLogEvents } from "../state/schema.js";
import type { SessionError, TurnRow } from "./types.js";

export interface LogEvent {
  eventName: string;
  requestId: string | null;
  ts: string; // ISO
  model: string | null;
  statusCode: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  attempt: number | null;
  error: string | null;
}

/** Events stored for a session, oldest first. null when the table is unavailable. */
export async function loadLogEvents(db: EngineDb, sessionId: string): Promise<LogEvent[] | null> {
  try {
    const rows = await db
      .select()
      .from(otelLogEvents)
      .where(eq(otelLogEvents.sessionId, sessionId))
      .orderBy(asc(otelLogEvents.ts), asc(otelLogEvents.id));
    return rows.map((r) => ({
      eventName: r.eventName,
      requestId: r.requestId,
      ts: r.ts.toISOString(),
      model: r.model,
      statusCode: r.statusCode,
      durationMs: r.durationMs,
      ttftMs: r.ttftMs,
      attempt: r.attempt,
      error: r.error,
    }));
  } catch {
    return null;
  }
}

/** Deterministic next step for an error, by HTTP status. */
export function nextStepFor(eventName: string, statusCode: number | null): string {
  if (eventName === "api_retries_exhausted") {
    return "All retries failed: check that the upstream provider or local model server is running and reachable, then retry.";
  }
  if (statusCode === 400) {
    return "The endpoint rejected the request. For a local model check its chat template and tool support; for a provider check the request is valid for that model.";
  }
  if (statusCode === 401 || statusCode === 403) return "Credentials were refused: check the API key or token for this endpoint.";
  if (statusCode === 404) return "Model or route not found: check the model id and ANTHROPIC_BASE_URL.";
  if (statusCode === 408 || statusCode === 429) return "Rate limited or timed out: wait and retry, or lower request concurrency.";
  if (statusCode === 413) return "Request too large: compact the conversation or use a model with a larger context window.";
  if (statusCode !== null && statusCode >= 500) {
    return "The endpoint failed internally: check the provider status or the local model server logs, then retry.";
  }
  return "See the error text and check the endpoint logs.";
}

const UNMATCHED_CAP = 100;

function errorOf(e: LogEvent): SessionError {
  return {
    ts: e.ts,
    type: e.eventName === "api_retries_exhausted" ? "retries_exhausted" : e.statusCode !== null ? `http_${e.statusCode}` : "api_error",
    cause: e.error !== null ? e.error : "no error text recorded",
    nextStep: nextStepFor(e.eventName, e.statusCode),
    source: "otel",
    model: e.model,
    statusCode: e.statusCode,
    requestId: e.requestId,
    attempts: e.attempt,
  };
}

const ATTEMPTS_SHOWN = 10;

/**
 * Every api_error of one request, in order, in the cause text: "#1 http_429: … | #2 http_500: …"
 * (the TurnRow.error contract has no list field, so earlier attempts ride in `cause`; type and next
 * step stay those of the LAST attempt). A single attempt is just its own cause.
 */
function causeOfAttempts(errs: readonly LogEvent[], lastCause: string): string {
  if (errs.length === 1) return lastCause;
  const shown = errs.slice(-ATTEMPTS_SHOWN);
  const first = errs.length - shown.length;
  const lines = shown.map((e, i) => `#${e.attempt !== null ? e.attempt : first + i + 1} ${errorOf(e).type}: ${errorOf(e).cause}`);
  return (first > 0 ? `(${first} earlier attempt${first === 1 ? "" : "s"} omitted) ` : "") + lines.join(" | ");
}

export interface LogJoin {
  exporterOn: boolean;
  latency: Map<string, TurnRow["latency"]>;
  error: Map<string, NonNullable<TurnRow["error"]>>;
  unmatchedErrors: SessionError[];
}

/**
 * Join events to turns by exact request id. `exporterOn` is true when the
 * session has any api_request / api_error / api_retries_exhausted event; without it
 * nothing is joined and every turn stays "logs_exporter_off". If two api_request
 * events carry the same request id the join is ambiguous and the turn's latency is
 * `na(no_match)` (never a guess).
 */
export function joinLogEvents(
  turns: readonly { messageId: string; requestId: string | null }[],
  events: readonly LogEvent[] | null | undefined,
): LogJoin {
  const out: LogJoin = { exporterOn: false, latency: new Map(), error: new Map(), unmatchedErrors: [] };
  if (!events) return out;
  // any stored event counts: a session whose only record is api_retries_exhausted still has error data
  out.exporterOn = events.some((e) => e.eventName === "api_request" || e.eventName === "api_error" || e.eventName === "api_retries_exhausted");
  if (!out.exporterOn) return out;

  const reqById = new Map<string, LogEvent[]>();
  const errById = new Map<string, LogEvent[]>();
  for (const e of events) {
    if (e.requestId === null) continue;
    const m = e.eventName === "api_request" ? reqById : e.eventName === "api_error" ? errById : null;
    if (m === null) continue;
    const arr = m.get(e.requestId);
    if (arr) arr.push(e);
    else m.set(e.requestId, [e]);
  }
  const matchedErr = new Set<LogEvent>();
  for (const t of turns) {
    if (t.requestId === null) continue;
    const reqs = reqById.get(t.requestId);
    const dur = reqs !== undefined && reqs.length === 1 ? reqs[0]!.durationMs : null;
    if (reqs !== undefined && dur !== null) {
      const ttft = reqs[0]!.ttftMs;
      // A first token later than the whole request is impossible (also dropped at ingest): never show it.
      out.latency.set(t.messageId, { kind: "ms", ms: dur, ttftMs: ttft !== null && ttft > dur ? null : ttft });
    }
    const errs = errById.get(t.requestId);
    if (errs !== undefined && errs.length > 0) {
      for (const e of errs) matchedErr.add(e);
      const last = errs[errs.length - 1]!; // events are time-ordered: the final attempt's error is the summary
      const s = errorOf(last);
      out.error.set(t.messageId, { type: s.type, cause: causeOfAttempts(errs, s.cause), nextStep: s.nextStep, source: "otel" });
    }
  }
  const unmatched = events
    .filter((e) => (e.eventName === "api_error" || e.eventName === "api_retries_exhausted") && !matchedErr.has(e))
    .map(errorOf);
  out.unmatchedErrors = unmatched.slice(-UNMATCHED_CAP);
  return out;
}
