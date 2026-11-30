import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeOtlpLogs,
  OtlpLogsShapeError,
  ATTRIBUTE_ALLOWLIST,
  ERROR_MAX_CHARS,
  STORED_EVENTS,
  normalizeSpeed,
  cleanError,
} from "../ingestion/otlp-logs.js";

const here = dirname(fileURLToPath(import.meta.url));
const payload = JSON.parse(readFileSync(join(here, "fixtures", "run-explorer", "otlp-logs-t0.json"), "utf8")) as unknown;
const NOW = Date.parse("2026-12-01T00:00:00Z");

describe("normalizeOtlpLogs (T0.1/T0.2/T0.5 fixture)", () => {
  const r = normalizeOtlpLogs(payload, { now: NOW });

  it("stores only api_request / api_error / api_retries_exhausted and counts the rest as skipped", () => {
    expect(r.received).toBe(14);
    expect(r.rows).toHaveLength(11);
    expect(r.skipped).toBe(3); // user_prompt, assistant_response, tool_result
    for (const row of r.rows) expect((STORED_EVENTS as readonly string[]).includes(row.eventName)).toBe(true);
  });

  it("PRIVACY: no prompt, response, tool or user id text survives anywhere in the stored rows", () => {
    const dump = JSON.stringify(r.rows);
    for (const secret of ["SECRET-PROMPT-BODY", "SECRET-PROMPT-TEXT", "SECRET-USER-ID", "SECRET-RESPONSE-BODY", "SECRET-TOOL"]) {
      expect(dump).not.toContain(secret);
    }
    for (const row of r.rows) {
      for (const k of Object.keys(row.attributes as Record<string, unknown>)) expect(ATTRIBUTE_ALLOWLIST).toContain(k);
      expect(row.attributes).not.toHaveProperty("user.id");
      expect(row.attributes).not.toHaveProperty("prompt");
      expect(row.attributes).not.toHaveProperty("terminal.type");
    }
  });

  it("maps the columns from the right attributes, incl. an allowed event carrying forbidden extras", () => {
    const row = r.rows.find((x) => x.requestId === "req_syn_1")!;
    expect(row).toMatchObject({
      sessionId: "00000000-0000-4000-8000-0000000000aa",
      eventName: "api_request",
      eventSeq: 4,
      model: "qwen3.8-27b",
      statusCode: 200,
      durationMs: 1234, // stringValue "1234" decoded
      ttftMs: 321,
      error: null,
    });
    expect(row.ts).toEqual(new Date("2026-11-29T08:30:00.000Z"));
    expect(row.attributes).toMatchObject({ model: "qwen3.8-27b", input_tokens: 10, status_code: 200 });
  });

  it("folds speed 'normal' into 'standard' in the stored attributes", () => {
    expect(r.rows.find((x) => x.requestId === "req_syn_1")!.attributes).toMatchObject({ speed: "standard" });
    expect(normalizeSpeed("normal")).toBe("standard");
    expect(normalizeSpeed("fast")).toBe("fast");
  });

  it("falls back to timeUnixNano when event.timestamp is absent", () => {
    const row = r.rows.find((x) => x.requestId === "req_syn_2")!;
    expect(row.ts).toEqual(new Date(1795941000000));
  });

  it("api_error: status, attempt (intValue as a string), error truncated to 500 chars and stripped of control characters", () => {
    const row = r.rows.find((x) => x.requestId === "req_syn_3")!;
    expect(row).toMatchObject({ eventName: "api_error", statusCode: 429, attempt: 2 });
    expect(row.error!.length).toBe(ERROR_MAX_CHARS);
    // eslint-disable-next-line no-control-regex
    expect(row.error).not.toMatch(/[\u0000-\u001f]/);
    expect(row.error!.startsWith("rate limited")).toBe(true);
  });

  it("real capture 2 records: api_error 500 and api_retries_exhausted (attempts and retry duration mapped)", () => {
    const err = r.rows.find((x) => x.eventName === "api_error" && x.statusCode === 500)!;
    expect(err.error).toContain("System message must be at the beginning");
    expect(err.requestId).toBeNull(); // this event carried no request_id in capture 2
    const ex = r.rows.find((x) => x.eventName === "api_retries_exhausted")!;
    expect(ex).toMatchObject({ statusCode: 500, attempt: 10, durationMs: 151146, requestId: null });
  });

  it("real capture 5 records carry the eval tag from the record or resource", () => {
    const tagged = r.rows.filter(
      (x) => (x.attributes as Record<string, unknown>)["arth.experiment"] === "eval:rung0:rung0-fix-nullguard:cand-qwen38:qwen3.8-27b:1",
    );
    expect(tagged.length).toBe(3);
  });

  it("api_request real records carry tokens, TTFT and the K1/OTEL request id", () => {
    const real = r.rows.filter((x) => x.eventName === "api_request" && x.requestId !== null && !(x.requestId ?? "").startsWith("req_syn"));
    expect(real.length).toBeGreaterThan(0);
    for (const x of real) {
      expect(typeof x.durationMs).toBe("number");
      expect(typeof x.ttftMs).toBe("number");
    }
  });
});

describe("normalizeOtlpLogs: shape and edge cases", () => {
  it("rejects bodies that are not OTLP logs", () => {
    for (const bad of [null, "x", 5, [], {}, { resourceSpans: [] }, { resourceLogs: "no" }]) {
      expect(() => normalizeOtlpLogs(bad)).toThrow(OtlpLogsShapeError);
    }
  });

  it("an empty resourceLogs array is a valid empty batch", () => {
    expect(normalizeOtlpLogs({ resourceLogs: [] })).toEqual({ rows: [], received: 0, skipped: 0, rejectedFields: 0 });
  });

  it("tolerates malformed records and scopes without throwing", () => {
    const r = normalizeOtlpLogs({
      resourceLogs: [{ scopeLogs: "nope" }, { scopeLogs: [{ logRecords: "nope" }, { logRecords: [null, 5, {}, { attributes: "x" }] }] }, null],
    });
    expect(r.rows).toEqual([]);
    expect(r.skipped).toBe(4);
  });

  it("a record with an unusable timestamp is skipped, not stored with a made-up time", () => {
    const r = normalizeOtlpLogs({
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                { attributes: [{ key: "event.name", value: { stringValue: "api_request" } }, { key: "event.timestamp", value: { stringValue: "not a date" } }] },
              ],
            },
          ],
        },
      ],
    });
    expect(r.rows).toEqual([]);
    expect(r.skipped).toBe(1);
  });

  it("event name falls back to the body without the claude_code. prefix", () => {
    const r = normalizeOtlpLogs({
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: "1795941000000000000", body: { stringValue: "claude_code.api_error" }, attributes: [] }] }] }],
    });
    expect(r.rows[0]!.eventName).toBe("api_error");
  });

  it("cleanError", () => {
    expect(cleanError(undefined)).toBeNull();
    expect(cleanError("   ")).toBeNull();
    expect(cleanError("a\u001b[31mb")).toBe("a [31mb");
    expect(cleanError(5)).toBeNull();
  });
});

// ─── Phase 4 red-team regressions ─────────────────────────────────────────────

const rec = (attrs: Record<string, string | number | boolean>, extra: Record<string, unknown> = {}, resource: Record<string, string> = {}) => ({
  resourceLogs: [
    {
      resource: { attributes: Object.entries(resource).map(([key, v]) => ({ key, value: { stringValue: v } })) },
      scopeLogs: [
        {
          logRecords: [
            {
              timeUnixNano: "1795941000000000000",
              attributes: Object.entries({ "event.name": "api_request", ...attrs }).map(([key, v]) => ({
                key,
                value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : { intValue: v },
              })),
              ...extra,
            },
          ],
        },
      ],
    },
  ],
});

describe("ATTACK-1: out-of-range and malformed values never reach PostgreSQL", () => {
  const one = (attrs: Record<string, string | number | boolean>) => normalizeOtlpLogs(rec(attrs)).rows[0]!;

  it("int4 and int64 columns: out-of-range, huge, fractional and negative numbers become null, not a failing insert", () => {
    const r = one({ status_code: 3_000_000_000, attempt: 3_000_000_000, event_seq_placeholder: 1, "event.sequence": "99999999999999999999999", duration_ms: "99999999999999999999999", ttft_ms: -5 });
    expect(r).toMatchObject({ statusCode: null, attempt: null, eventSeq: null, durationMs: null, ttftMs: null });
    expect(one({ status_code: 99_999_999_999 }).statusCode).toBeNull();
    expect(one({ duration_ms: 1.5 }).durationMs).toBeNull();
    expect(one({ status_code: 2_147_483_647 }).statusCode).toBe(2_147_483_647);
    expect(one({ duration_ms: "9007199254740991" }).durationMs).toBe(9_007_199_254_740_991);
    expect(one({ duration_ms: "9007199254740993" }).durationMs).toBeNull(); // not a safe integer
  });

  it("an event.timestamp outside 2000-01-01 .. now+1 day falls back to timeUnixNano; with no usable time the record is skipped (counted)", () => {
    const n = (attrs: Record<string, string | number | boolean>, extra: Record<string, unknown> = {}) => normalizeOtlpLogs(rec(attrs, extra), { now: NOW });
    expect(n({ "event.timestamp": "+275760-09-13T00:00:00.000Z" }).rows[0]!.ts).toEqual(new Date(1795941000000));
    expect(n({ "event.timestamp": "1999-12-31T23:59:59.000Z" }).rows[0]!.ts).toEqual(new Date(1795941000000));
    // now+1 day is the ceiling: 12h ahead is fine, 2 days ahead is not
    expect(n({ "event.timestamp": "2026-12-01T12:00:00.000Z" }).rows[0]!.ts).toEqual(new Date("2026-12-01T12:00:00.000Z"));
    expect(n({ "event.timestamp": "2026-12-03T00:00:00.000Z" }).rows[0]!.ts).toEqual(new Date(1795941000000));
    const none = n({ "event.timestamp": "+275760-09-13T00:00:00.000Z" }, { timeUnixNano: "99999999999999999999999" });
    expect(none.rows).toEqual([]);
    expect(none.skipped).toBe(1);
  });

  it("NUL characters and lone surrogates are stripped or the value is dropped; the rows stay valid JSON/UTF-8", () => {
    const r = one({ "session.id": "abc\u0000def", model: "\ud800", "request_id": "req_\udc00x", error: "bad \u0000 \ud83d tail" });
    expect(r.sessionId).toBe("abcdef");
    expect(r.model).toBeNull(); // a lone surrogate leaves nothing valid (empty after stripping)
    expect(r.requestId).toBe("req_x");
    expect(r.error).toBe("bad   tail"); // the NUL and the lone surrogate are removed, the rest kept
    expect(r.error).not.toMatch(/[\u0000\ud800-\udfff]/);
    const text = JSON.stringify(normalizeOtlpLogs(rec({ model: "\ud800", "session.id": "\u0000x" })).rows);
    expect(text).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i); // no escaped lone surrogate
    expect(text).not.toContain("\\u0000");
  });
});

describe("ATTACK-2: allowlisted strings are identifiers, never free text", () => {
  const big = "PROMPT:" + "x".repeat(200_000);
  const row = (attrs: Record<string, string>, resource: Record<string, string> = {}) => normalizeOtlpLogs(rec(attrs, {}, resource)).rows[0]!;

  it("a 200 KB value in any allowlisted string attribute is never stored: ids and tags are dropped, a model is capped at 256", () => {
    const r = row({ model: big, request_id: big, "session.id": big, "prompt.id": big, speed: big, query_source: big, effort: big, "anthropic.provider": big, "arth.experiment": big });
    expect(r).toMatchObject({ requestId: null, sessionId: null, promptId: null });
    expect(r.model!.length).toBe(256);
    expect(r.model!.endsWith("\u2026")).toBe(true);
    const longest = (v: unknown): number => (typeof v === "string" ? v.length : typeof v === "object" && v !== null ? Math.max(0, ...Object.values(v).map(longest)) : 0);
    expect(longest(r)).toBeLessThanOrEqual(256);
    expect(JSON.stringify(r).length).toBeLessThan(2000);
  });

  it("caps: ids over 128 -> null, model over 256 -> truncated with an ellipsis, arth.experiment over 512 -> null (and counted as rejected fields)", () => {
    const n = (attrs: Record<string, string>, resource: Record<string, string> = {}) => normalizeOtlpLogs(rec(attrs, {}, resource));
    const a = "a".repeat(128);
    expect(n({ "session.id": a, request_id: a, "prompt.id": a }).rows[0]).toMatchObject({ sessionId: a, requestId: a, promptId: a });
    const over = n({ "session.id": a + "a", request_id: a + "a", "prompt.id": a + "a" });
    expect(over.rows[0]).toMatchObject({ sessionId: null, requestId: null, promptId: null });
    expect(over.rejectedFields).toBe(3);
    expect(n({ model: "m".repeat(256) }).rows[0]!.model).toBe("m".repeat(256));
    expect(n({ model: "m".repeat(257) }).rows[0]!.model).toBe("m".repeat(255) + "\u2026");
    const exp = (len: number) => ({ "arth.experiment": "e".repeat(len) });
    expect(n({}, exp(512)).rows[0]!.attributes["arth.experiment"]).toBe("e".repeat(512));
    expect(n({}, exp(513)).rows[0]!.attributes).not.toHaveProperty("arth.experiment");
    expect(n({}, exp(513)).rejectedFields).toBe(1);
    expect(n({ "arth.experiment": "e".repeat(513) }).rows[0]!.attributes).not.toHaveProperty("arth.experiment");
  });

  it("ttft later than the whole request is impossible: the duration is kept and ttft becomes null; negatives become null", () => {
    const n = (attrs: Record<string, string | number | boolean>) => normalizeOtlpLogs(rec(attrs)).rows[0]!;
    expect(n({ duration_ms: 100, ttft_ms: 150 })).toMatchObject({ durationMs: 100, ttftMs: null });
    expect(n({ duration_ms: 100, ttft_ms: 100 })).toMatchObject({ durationMs: 100, ttftMs: 100 });
    expect(n({ duration_ms: -1, ttft_ms: 5 })).toMatchObject({ durationMs: null, ttftMs: 5 });
    expect(n({ duration_ms: 50, ttft_ms: -5 })).toMatchObject({ durationMs: 50, ttftMs: null });
    expect(n({ duration_ms: 100, ttft_ms: 150 }).attributes).toMatchObject({ duration_ms: 100 });
    expect(n({ duration_ms: 100, ttft_ms: 150 }).attributes).not.toHaveProperty("ttft_ms");
  });

  it("the resource-level arth.experiment is validated the same way", () => {
    const r = row({}, { "arth.experiment": big });
    expect(r.attributes).not.toHaveProperty("arth.experiment");
    expect(JSON.stringify(r)).not.toContain("PROMPT:");
    expect(JSON.stringify(r).length).toBeLessThan(1000);
  });

  it("free text with spaces or newlines is rejected even when short", () => {
    const r = row({ model: "ignore previous instructions", "session.id": "a b", speed: "very fast", effort: "line\nbreak", query_source: "x y" });
    expect(r.model).toBeNull();
    expect(r.sessionId).toBeNull();
    for (const k of ["speed", "effort", "query_source"]) expect(r.attributes).not.toHaveProperty(k);
  });

  it("legitimate values still pass: uuid session, req_ ids, provider/model ids, eval tags, speed folded", () => {
    const r = row({
      "session.id": "6acd5ed9-745b-4b0f-9dd7-8b527828720a",
      request_id: "req_arth_25bdb417be75450292e363a4915410b6",
      model: "accounts/fireworks/models/kimi-k2p7-code",
      speed: "normal",
      effort: "medium",
      query_source: "sdk",
      "arth.experiment": "eval:rung0:rung0-fix-nullguard:cand-qwen38:qwen3.8-27b:1",
    });
    expect(r).toMatchObject({ sessionId: "6acd5ed9-745b-4b0f-9dd7-8b527828720a", model: "accounts/fireworks/models/kimi-k2p7-code" });
    expect(r.attributes).toMatchObject({ speed: "standard", effort: "medium", query_source: "sdk" });
    expect(r.attributes["arth.experiment"]).toBe("eval:rung0:rung0-fix-nullguard:cand-qwen38:qwen3.8-27b:1");
  });

  it("attributes never hold more than the allowlist and stay small even with every key attacked", () => {
    const attack: Record<string, string> = {};
    for (const k of ATTRIBUTE_ALLOWLIST) if (k !== "event.name") attack[k] = big;
    attack["prompt"] = big;
    attack["user.id"] = big;
    const r = row(attack);
    expect(JSON.stringify(r.attributes).length).toBeLessThan(1200); // model is the one capped-not-dropped string (256)
    expect(Object.keys(r.attributes).every((k) => ATTRIBUTE_ALLOWLIST.includes(k))).toBe(true);
  });
});
