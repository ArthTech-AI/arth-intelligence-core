/**
 * B10: latency, TTFT and errors joined to turns by exact request id.
 * SC-8 (latency coverage with the exporter on, "n/a" with it off) and SC-9
 * (the error cause in one action), using real T0 capture 2 / 3 records.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOtlpLogs } from "../ingestion/otlp-logs.js";
import { joinLogEvents, nextStepFor, type LogEvent } from "../run-explorer/log-events.js";
import { buildTimelineFromTranscripts } from "../run-explorer/read-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "fixtures", "run-explorer");
const fx = (n: string): string => readFileSync(join(fixDir, n), "utf8");
const NOW = new Date("2026-11-29T09:00:00Z");

function events(file: string): LogEvent[] {
  return normalizeOtlpLogs(JSON.parse(fx(file)) as unknown, { now: Date.parse("2026-12-01T00:00:00Z") }).rows.map((r) => ({
    eventName: r.eventName,
    requestId: r.requestId ?? null,
    ts: (r.ts as Date).toISOString(),
    model: r.model ?? null,
    statusCode: r.statusCode ?? null,
    durationMs: r.durationMs ?? null,
    ttftMs: r.ttftMs ?? null,
    attempt: r.attempt ?? null,
    error: r.error ?? null,
  }));
}

const build = (transcript: string, logEvents: LogEvent[] | null, sessionId = "s") =>
  buildTimelineFromTranscripts({
    sessionId,
    transcripts: [{ path: transcript, text: fx(transcript), mtimeMs: 0 }],
    now: NOW,
    logEvents,
  });

describe("SC-8: latency and TTFT from OTEL api_request (T0 capture 3 re-run, real request ids)", () => {
  const tl = build("proxy-t0-3k1.jsonl", events("otlp-logs-t0-3k1.json"));

  it("exporter on: every turn gets latency, coverage 100% (>= 95%)", () => {
    expect(tl.logsExporter).toBe("on");
    expect(tl.errorDataPresent).toBe(true);
    const withMs = tl.turns.filter((t) => t.latency.kind === "ms");
    expect(withMs.length / tl.turns.length).toBeGreaterThanOrEqual(0.95);
  });

  it("carries duration and TTFT verbatim, including the ~102 s cold first token", () => {
    expect(tl.turns.map((t) => t.latency)).toEqual([
      { kind: "ms", ms: 105188, ttftMs: 102252 },
      { kind: "ms", ms: 6608, ttftMs: 1363 },
      { kind: "ms", ms: 10479, ttftMs: 1987 },
    ]);
  });

  it("no errors recorded and error data present: error is null meaning 'no error'", () => {
    expect(tl.turns.every((t) => t.error === null)).toBe(true);
    expect(tl.unmatchedErrors).toEqual([]);
  });

  it("exporter off (no events): latency is n/a (logs_exporter_off), errorDataPresent false, never 0", () => {
    for (const none of [null, []]) {
      const off = build("proxy-t0-3k1.jsonl", none);
      expect(off.logsExporter).toBe("off");
      expect(off.errorDataPresent).toBe(false);
      expect(off.turns.every((t) => t.latency.kind === "na" && t.latency.reason === "logs_exporter_off")).toBe(true);
      expect(off.unmatchedErrors).toEqual([]);
    }
  });
});

describe("join rules (strict, exact request id)", () => {
  const ev = events("otlp-logs-t0.json");
  const tl = build("otel-join.jsonl", ev, "00000000-0000-4000-8000-0000000000aa");

  it("matches api_request by request id; missing duration / no request id / unknown id are na(no_match), not 0", () => {
    expect(tl.turns[0]!.latency).toEqual({ kind: "ms", ms: 1234, ttftMs: 321 }); // req_syn_1, stringValue "1234" decoded
    expect(tl.turns[1]!.latency).toEqual({ kind: "ms", ms: 50, ttftMs: null }); // req_syn_2, no ttft recorded
    expect(tl.turns[2]!.latency).toEqual({ kind: "na", reason: "no_match" }); // req_syn_3 only has an api_error
    expect(tl.turns[3]!.latency).toEqual({ kind: "na", reason: "no_match" }); // no request id on the turn
    expect(tl.turns[4]!.latency).toEqual({ kind: "na", reason: "no_match" }); // id not in the logs
  });

  it("SC-9 per-turn: an api_error with the turn's request id becomes the turn's error (type, cause, next step)", () => {
    const e = tl.turns[2]!.error!;
    expect(e).toMatchObject({ type: "http_429", source: "otel" });
    expect(e.cause.startsWith("rate limited")).toBe(true);
    expect(e.nextStep).toBe(nextStepFor("api_error", 429));
    expect(tl.turns.filter((t) => t.error !== null)).toHaveLength(1);
  });

  it("an ambiguous request id (two api_request events) is not joined", () => {
    const dup: LogEvent = { ...ev.find((x) => x.requestId === "req_syn_1")!, durationMs: 9999 };
    const j = joinLogEvents([{ messageId: "m", requestId: "req_syn_1" }], [...ev, dup]);
    expect(j.latency.has("m")).toBe(false);
  });

  it("the turn's error is the LAST attempt's api_error for that request id", () => {
    const mk = (status: number, ts: string): LogEvent => ({
      eventName: "api_error", requestId: "r1", ts, model: null, statusCode: status, durationMs: null, ttftMs: null, attempt: 1, error: `e${status}`,
    });
    const j = joinLogEvents([{ messageId: "m", requestId: "r1" }], [mk(429, "2026-11-29T08:00:00.000Z"), mk(500, "2026-11-29T08:00:05.000Z")]);
    // type / next step of the last attempt; the cause lists both attempts in order (A8d)
    expect(j.error.get("m")).toMatchObject({ type: "http_500", cause: "#1 http_429: e429 | #1 http_500: e500" });
  });
});

describe("SC-9: error cause in one action, from real capture 2 (Qwen template rejects mid-conversation system messages)", () => {
  // Capture 2 failed every request: no assistant message exists, so the errors cannot attach to a turn.
  const ev = events("otlp-logs-t0.json");
  const tl = build("otel-join.jsonl", ev, "00000000-0000-4000-8000-0000000000aa");

  it("unmatched errors list the cause, status and next step; retries exhausted is its own entry", () => {
    const err = tl.unmatchedErrors.find((e) => e.type === "http_500")!;
    expect(err.cause).toContain("System message must be at the beginning");
    expect(err.source).toBe("otel");
    expect(err.nextStep).toBe(nextStepFor("api_error", 500));
    expect(err.nextStep.length).toBeGreaterThan(20);
    const ex = tl.unmatchedErrors.find((e) => e.type === "retries_exhausted")!;
    expect(ex).toMatchObject({ statusCode: 500, attempts: 10 });
    expect(ex.nextStep).toBe(nextStepFor("api_retries_exhausted", 500));
  });

  it("an error that matched a turn is not repeated in the unmatched list", () => {
    expect(tl.unmatchedErrors.some((e) => e.requestId === "req_syn_3")).toBe(false);
    // capture 1's real 404 (unknown model) has no transcript turn here, so it stays in the unmatched list
    const nf = tl.unmatchedErrors.find((e) => e.requestId === "req_011ChWteHue62Vz948mP5Szc")!;
    expect(nf).toMatchObject({ type: "http_404", cause: "model: claude-does-not-exist-t0" });
    expect(nf.nextStep).toContain("model id");
  });

  it("nextStepFor covers the status classes", () => {
    for (const [s, word] of [[400, "rejected"], [401, "Credentials"], [403, "Credentials"], [404, "not found"], [408, "Rate limited"], [429, "Rate limited"], [413, "too large"], [500, "failed internally"], [503, "failed internally"]] as const) {
      expect(nextStepFor("api_error", s)).toContain(word);
    }
    expect(nextStepFor("api_error", null)).toContain("error text");
    expect(nextStepFor("api_retries_exhausted", 500)).toContain("retries failed");
  });
});

describe("exporter on but a session with only errors", () => {
  it("api_error alone turns errorDataPresent on; turns without events have latency no_match, not logs_exporter_off", () => {
    const only = events("otlp-logs-t0.json").filter((e) => e.eventName === "api_error");
    const tl = build("otel-join.jsonl", only, "00000000-0000-4000-8000-0000000000aa");
    expect(tl.errorDataPresent).toBe(true);
    expect(tl.turns[0]!.latency).toEqual({ kind: "na", reason: "no_match" });
  });
});

describe("Phase 4 ATTACK-3: api_retries_exhausted alone is error data", () => {
  const only = events("otlp-logs-t0.json").filter((e) => e.eventName === "api_retries_exhausted");

  it("exporterOn / errorDataPresent are true and the terminal error is listed, not hidden as 'exporter off'", () => {
    expect(only).toHaveLength(1);
    const j = joinLogEvents([], only);
    expect(j.exporterOn).toBe(true);
    expect(j.unmatchedErrors).toHaveLength(1);
    expect(j.unmatchedErrors[0]).toMatchObject({ type: "retries_exhausted", attempts: 10 });
    const tl = build("otel-join.jsonl", only, "00000000-0000-4000-8000-0000000000aa");
    expect(tl.errorDataPresent).toBe(true);
    expect(tl.logsExporter).toBe("on");
    expect(tl.unmatchedErrors.map((e) => e.type)).toEqual(["retries_exhausted"]);
    expect(tl.turns.every((t) => t.latency.kind === "na" && t.latency.reason === "no_match")).toBe(true);
  });
});

describe("A8(d): every attempt of a failing request is shown, in order; the last is the summary", () => {
  const mk = (attempt: number, status: number, error: string, sec: string): LogEvent => ({
    eventName: "api_error", requestId: "r9", ts: `2026-11-29T08:00:${sec}.000Z`, model: "m", statusCode: status, durationMs: 10, ttftMs: null, attempt, error,
  });

  it("type and next step come from the last attempt; the cause lists every attempt with its status", () => {
    const j = joinLogEvents([{ messageId: "m", requestId: "r9" }], [mk(1, 429, "slow down", "01"), mk(2, 429, "slow down", "02"), mk(3, 500, "boom", "03")]);
    const e = j.error.get("m")!;
    expect(e.type).toBe("http_500");
    expect(e.nextStep).toBe(nextStepFor("api_error", 500));
    expect(e.cause).toBe("#1 http_429: slow down | #2 http_429: slow down | #3 http_500: boom");
  });

  it("a single attempt keeps its plain cause; very long runs show the newest 10 and say how many are omitted", () => {
    expect(joinLogEvents([{ messageId: "m", requestId: "r9" }], [mk(1, 500, "only", "01")]).error.get("m")!.cause).toBe("only");
    const many = Array.from({ length: 13 }, (_, i) => mk(i + 1, 429, "x", String(10 + i)));
    const c = joinLogEvents([{ messageId: "m", requestId: "r9" }], many).error.get("m")!.cause;
    expect(c.startsWith("(3 earlier attempts omitted) #4 http_429")).toBe(true);
    expect(c.split(" | ")).toHaveLength(10);
  });

  it("a ttft above the duration is never shown even if it reached the table", () => {
    const e: LogEvent = { eventName: "api_request", requestId: "r", ts: "2026-11-29T08:00:01.000Z", model: "m", statusCode: 200, durationMs: 100, ttftMs: 5000, attempt: null, error: null };
    expect(joinLogEvents([{ messageId: "m", requestId: "r" }], [e]).latency.get("m")).toEqual({ kind: "ms", ms: 100, ttftMs: null });
  });

  it("duplicate api_request ids are ambiguous: latency is na(no_match), documented behaviour", () => {
    const req = (ms: number): LogEvent => ({ eventName: "api_request", requestId: "dup", ts: "2026-11-29T08:00:01.000Z", model: "m", statusCode: 200, durationMs: ms, ttftMs: null, attempt: null, error: null });
    const j = joinLogEvents([{ messageId: "m", requestId: "dup" }], [req(10), req(20)]);
    expect(j.latency.has("m")).toBe(false);
  });
});
