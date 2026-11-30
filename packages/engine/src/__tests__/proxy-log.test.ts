import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseProxyLog,
  normalizeModelId,
  MAX_PROXY_LOG_BYTES,
  parseProxyTimestamp,
  joinTurns,
  routingOfLine,
  loadProxyLog,
  clearProxyLogCache,
  WINDOW_BEFORE_MS,
  WINDOW_AFTER_MS,
  type ProxyLine,
} from "../run-explorer/proxy-log.js";
import { extractTurns } from "../run-explorer/extract-turns.js";
import { buildRunTimeline, buildTimelineFromTranscripts, parseEvalTag } from "../run-explorer/read-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "fixtures", "run-explorer");
const fx = (n: string): string => readFileSync(join(fixDir, n), "utf8");
const S = "00000000-0000-4000-8000-000000000020";
/** parseProxyLog for test snippets: terminate the last line, as a real (complete) log is. */
const P = (text: string) => parseProxyLog(text.endsWith("\n") ? text : text + "\n");
const NOW = new Date("2026-11-29T09:00:00Z");

/**
 * A canonical proxy log line from a shorthand: `model= upstream= status= duration_ms= request_id= session_id=`
 * in any order, any other token is a flag. Emitted in the real order:
 * model upstream status duration_ms bytes_in bytes_out [request_id session_id] [flags].
 */
const line = (rest: string, ts = "2026-11-29T00:00:10-0800"): string => {
  const kv = new Map<string, string>();
  const order: string[] = [];
  const flags: string[] = [];
  for (const tok of rest.split(" ").filter(Boolean)) {
    const m = /^(model|upstream|status|duration_ms|request_id|session_id)=(.*)$/.exec(tok);
    if (m) {
      if (m[1] === "request_id" || m[1] === "session_id" || !kv.has(m[1]!)) kv.set(m[1]!, m[2]!);
      if (!order.includes(m[1]!)) order.push(m[1]!);
    } else flags.push(tok);
  }
  const ids = kv.has("request_id") || kv.has("session_id") ? ` request_id=${kv.get("request_id") ?? "-"} session_id=${kv.get("session_id") ?? "-"}` : "";
  return (
    `${ts} POST /v1/messages model=${kv.get("model") ?? "-"} upstream=${kv.get("upstream") ?? "anthropic"} status=${kv.get("status") ?? "200"}` +
    ` duration_ms=${kv.get("duration_ms") ?? "5"} bytes_in=1 bytes_out=2${ids}${flags.length ? " " + flags.join(" ") : ""}`
  );
};
const parse1 = (text: string): ProxyLine => P(text.endsWith("\n") ? text : text + "\n").lines[0]!;
const turn = (messageId: string, tsLast: string, requestId: string | null = null, model = "a") => ({
  messageId,
  requestId,
  model,
  tsLastMs: Date.parse(tsLast),
});

describe("parseProxyTimestamp (timezone)", () => {
  it("applies the numeric offset: 00:27:34-0800 is 08:27:34Z", () => {
    expect(parseProxyTimestamp("2026-11-29T00:27:34-0800")).toBe(Date.parse("2026-11-29T08:27:34Z"));
    expect(parseProxyTimestamp("2026-11-29T13:57:34+0530")).toBe(Date.parse("2026-11-29T08:27:34Z"));
    expect(parseProxyTimestamp("2026-11-29T08:27:34+0000")).toBe(Date.parse("2026-11-29T08:27:34Z"));
  });

  it("rejects anything else", () => {
    expect(parseProxyTimestamp("2026-11-29 00:27:34")).toBeNull();
    expect(parseProxyTimestamp("2026-11-29T00:27:34Z")).toBeNull();
    expect(parseProxyTimestamp("garbage")).toBeNull();
  });
});

describe("parseProxyLog: by key name, not position", () => {
  it("parses a K1 line", () => {
    const l = parse1(
      line("model=m/x upstream=u status=200 duration_ms=12 request_id=req_1 session_id=sess-1 inline_system_folded=1"),
    );
    expect(l).toMatchObject({
      method: "POST",
      path: "/v1/messages",
      model: "m/x",
      upstream: "u",
      status: 200,
      durationMs: 12,
      requestId: "req_1",
      sessionId: "sess-1",
      flags: ["inline_system_folded=1"],
    });
  });

  it("is order-independent", () => {
    const a = parse1(line("session_id=s request_id=r status=200 upstream=u model=m duration_ms=5"));
    expect(a).toMatchObject({ model: "m", upstream: "u", status: 200, durationMs: 5, requestId: "r", sessionId: "s" });
  });

  it("takes the LAST request_id / session_id on a line (anti-forgery)", () => {
    const l = parse1(line("model=m status=200 request_id=req_forged session_id=other request_id=req_real session_id=mine"));
    expect(l.requestId).toBe("req_real");
    expect(l.sessionId).toBe("mine");
  });

  it('"-" and empty mean absent; old proxy lines have neither', () => {
    expect(parse1(line("model=m status=200 request_id=- session_id=-"))).toMatchObject({ requestId: null, sessionId: null });
    expect(parse1(line("model=m status=200"))).toMatchObject({ requestId: null, sessionId: null });
  });

  it("keeps every other token as a flag, in order (guard, outage, fallback_from, upstream_request_id_rejected, bare flags)", () => {
    const l = parse1(
      line(
        "model=m status=200 request_id=- session_id=s guard=main_loop_repoint:claude-x outage=p:timeout fallback_from=p upstream_request_id_rejected=1 client_disconnected",
      ),
    );
    expect(l.flags).toEqual([
      "guard=main_loop_repoint:claude-x",
      "outage=p:timeout",
      "fallback_from=p",
      "upstream_request_id_rejected=1",
      "client_disconnected",
    ]);
  });

  it("reads start lines, ignores junk, tolerates CRLF and blank lines", () => {
    const p = P(
      "2026-11-29T00:00:00-0800 start version=0.1.0 subagents_only=True\r\n\r\nnot a log line\r\n2026-11-29T00:00:01-0800 stop\n" +
        line("model=m status=200") +
        "\r\n",
    );
    expect(p.starts).toEqual([{ endMs: Date.parse("2026-11-29T08:00:00Z"), subagentsOnly: true }]);
    expect(p.lines).toHaveLength(1);
    expect(p.ignored).toBe(2); // junk + the bare "stop" line has no METHOD/path
  });
});

describe("claude-agents #686 (merged): log-line format is unchanged, one new flag", () => {
  // arth_proxy.py on origin/main: the request line is still
  //   model= upstream= status= duration_ms= bytes_in= bytes_out= request_id= session_id= [flags]
  // and #686 adds the flag `outage_fallback=off` (x-arth-outage-fallback: off, eval cells). It must parse as a plain
  // flag and must not change routing: no fallback is attributed when the fallback is disabled.
  it("`outage_fallback=off` is kept as a flag; the line is still a plain proxy line", () => {
    const l = parse1(line("model=p/x upstream=p status=200 request_id=req_1 session_id=s outage_fallback=off inline_system_folded=1"));
    expect(l.flags).toEqual(["outage_fallback=off", "inline_system_folded=1"]);
    expect(routingOfLine(l)).toMatchObject({ reason: "proxy_plain", requested: null, answered: "x" });
  });

  it("a failed request with the fallback disabled (status 502, outage + outage_fallback=off flags) is never a turn line", () => {
    const l = P(line("model=p/x upstream=p status=502 request_id=req_x session_id=s outage=p:timeout outage_fallback=off error=timeout")).lines;
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z", "req_x", "x")], l, "s").size).toBe(0);
  });
});

describe("routingOfLine", () => {
  const L = (rest: string): ProxyLine => parse1(line(rest));
  it("repoint: requested is the provider model asked for, answered is the Claude pin", () => {
    const r = routingOfLine(L("model=p/x upstream=anthropic status=200 guard=main_loop_repoint:claude-sonnet-4-6"));
    expect(r).toMatchObject({ reason: "repoint", requested: "p/x", answered: "claude-sonnet-4-6" });
  });
  it("fallback: answered is the bare id of the model that answered, requested the primary provider", () => {
    const r = routingOfLine(L("model=glm/accounts/fireworks/models/glm-5p2 upstream=glm status=200 outage=kimi:timeout fallback_from=kimi"));
    expect(r).toMatchObject({ reason: "fallback", requested: "kimi", answered: "accounts/fireworks/models/glm-5p2" });
  });
  it("plain: provider path answers with the bare id; Claude passthrough with the model as logged", () => {
    expect(routingOfLine(L("model=p/q3 upstream=p status=200"))).toMatchObject({ reason: "proxy_plain", answered: "q3", requested: null });
    expect(routingOfLine(L("model=claude-haiku-4-5 upstream=anthropic status=200")).answered).toBe("claude-haiku-4-5");
  });
});

describe("join constants (fixed once from T0 capture 3, never tuned)", () => {
  it("are pinned", () => {
    expect(WINDOW_BEFORE_MS).toBe(0);
    expect(WINDOW_AFTER_MS).toBe(2000);
  });

  it("T0 capture 3 (scrubbed): all three real turns window-match, with offsets inside the constants", () => {
    const log = P(fx("proxy-t0-3.log"));
    expect(log.lines).toHaveLength(3);
    expect(log.starts[0]!.subagentsOnly).toBe(false);
    const turns = extractTurns(fx("proxy-t0-3.jsonl")).turns.map((t) => turn(t.messageId, t.tsLast, t.requestId, t.model));
    expect(turns).toHaveLength(3);
    const m = joinTurns(turns, log.lines, "811adf4a-8920-4b3f-baca-757481febce0");
    expect([...m.values()].map((x) => x.match)).toEqual(["window", "window", "window"]);
    const offsets = turns.map((t, i) => t.tsLastMs - log.lines[i]!.endMs);
    expect(offsets).toEqual([926, 785, 543]);
    for (const o of offsets) {
      expect(o).toBeGreaterThanOrEqual(WINDOW_BEFORE_MS);
      expect(o).toBeLessThan(WINDOW_AFTER_MS);
    }
  });
});

describe("T0 capture 3 re-run with the K1 proxy (SC-24 proven)", () => {
  const SID = "6acd5ed9-745b-4b0f-9dd7-8b527828720a";
  const log = P(fx("proxy-t0-3k1.log"));
  const turns = extractTurns(fx("proxy-t0-3k1.jsonl")).turns.map((t) => turn(t.messageId, t.tsLast, t.requestId, t.model));

  it("the proxy session_id equals the transcript session and all 3 request ids are exact matches (Tier 1)", () => {
    expect(log.lines.map((l) => l.sessionId)).toEqual([SID, SID, SID]);
    expect(log.lines.every((l) => l.requestId!.startsWith("req_arth_"))).toBe(true);
    const m = joinTurns(turns, log.lines, SID);
    expect([...m.values()].map((x) => x.match)).toEqual(["exact", "exact", "exact"]);
  });

  it("the same data without ids (old proxy) still window-matches 3/3; offsets stay inside the fixed window", () => {
    const stripped = log.lines.map((l) => ({ ...l, requestId: null, sessionId: null }));
    const m = joinTurns(turns.map((t) => ({ ...t, requestId: null })), stripped, SID);
    expect([...m.values()].map((x) => x.match)).toEqual(["window", "window", "window"]);
    const offsets = turns.map((t, i) => t.tsLastMs - log.lines[i]!.endMs);
    expect(offsets).toEqual([620, 264, 757]);
    for (const o of offsets) {
      expect(o).toBeGreaterThanOrEqual(WINDOW_BEFORE_MS);
      expect(o).toBeLessThan(WINDOW_AFTER_MS);
    }
  });

  it("the cold first turn (~105 s request) matches: the window is anchored on the request END, so ttft/duration do not matter", () => {
    expect(log.lines[0]!.durationMs).toBe(105179);
    const m = joinTurns(turns.map((t) => ({ ...t, requestId: null })), log.lines.map((l) => ({ ...l, requestId: null })), SID);
    expect(m.get(turns[0]!.messageId)).toMatchObject({ match: "window" });
    // the T0 capture 3 pre-K1 run: also ~104.7 s cold, offset 926 ms
    expect(P(fx("proxy-t0-3.log")).lines[0]!.durationMs).toBe(104720);
  });
});

describe("window derivation from ALL T0 samples (fixed once, never tuned)", () => {
  // n=34 real pairs: capture 3 pre-K1 (3), capture 3 K1 re-run (3), capture 5 eval cell (28).
  // Offsets are tsLast - E, E = request end truncated to the second. Observed [47, 995] ms; chosen
  // window [0, 2000): 0 because truncation cannot make tsLast precede E, 2000 = the 1 s truncation
  // ceiling the data saturates (max 995) + 1 s write-latency margin. Do not tune.
  const pairs = (log: string, jsonl: string): number[] => {
    const lines = P(fx(log)).lines.filter((l) => l.method === "POST" && l.path === "/v1/messages" && l.status === 200);
    const turns = extractTurns(fx(jsonl)).turns;
    expect(turns).toHaveLength(lines.length);
    return turns.map((t, i) => Date.parse(t.tsLast) - lines[i]!.endMs);
  };
  const c3 = pairs("proxy-t0-3.log", "proxy-t0-3.jsonl");
  const c3k1 = pairs("proxy-t0-3k1.log", "proxy-t0-3k1.jsonl");
  const c5 = pairs("proxy-t0-5.log", "proxy-t0-5.jsonl");
  const all = [...c3, ...c3k1, ...c5];

  it("the pooled sample is n=34, min 47 ms, max 995 ms, all inside the fixed window", () => {
    expect([c3.length, c3k1.length, c5.length, all.length]).toEqual([3, 3, 28, 34]);
    expect(Math.min(...all)).toBe(47);
    expect(Math.max(...all)).toBe(995);
    for (const o of all) {
      expect(o).toBeGreaterThanOrEqual(WINDOW_BEFORE_MS);
      expect(o).toBeLessThan(WINDOW_AFTER_MS);
    }
  });

  it("capture 5 (28 turns, pre-K1 proxy): all 28 window-match, each turn and each line having exactly one candidate", () => {
    const log = P(fx("proxy-t0-5.log"));
    const turns = extractTurns(fx("proxy-t0-5.jsonl")).turns.map((t) => turn(t.messageId, t.tsLast, null, t.model));
    const m = joinTurns(turns, log.lines, "00000000-0000-4000-8000-000000000031");
    expect(m.size).toBe(28);
    expect([...m.values()].every((x) => x.match === "window")).toBe(true);
    expect(new Set([...m.values()].map((x) => x.line)).size).toBe(28);
  });
});

describe("joinTurns Tier 1: exact request id", () => {
  const lines = P(
    [
      line("model=a status=200 request_id=req_1 session_id=x", "2026-11-29T00:00:10-0800"),
      line("model=b status=200 request_id=req_2 session_id=x", "2026-11-29T00:00:20-0800"),
    ].join("\n"),
  ).lines;

  it("matches by id regardless of time", () => {
    const m = joinTurns([turn("t1", "2026-11-29T20:00:00Z", "req_2")], lines, "x");
    expect(m.get("t1")).toMatchObject({ match: "exact" });
    expect(m.get("t1")!.line.model).toBe("b");
  });

  it("an id that appears on two log lines is ambiguous: unattributed, and not retried by the window", () => {
    const dup = P(
      [
        line("model=a status=200 request_id=req_d", "2026-11-29T00:00:10-0800"),
        line("model=b status=200 request_id=req_d", "2026-11-29T00:00:10-0800"),
        line("model=c status=200", "2026-11-29T00:00:10-0800"),
      ].join("\n"),
    ).lines;
    const m = joinTurns([turn("t1", "2026-11-29T08:00:10.500Z", "req_d")], dup, "x");
    expect(m.size).toBe(0);
  });

  it("a turn whose request id is absent from the log may still use the window against id-less lines", () => {
    const old = P(line("model=a status=200", "2026-11-29T00:00:10-0800")).lines;
    const m = joinTurns([turn("t1", "2026-11-29T08:00:10.500Z", "req_unknown")], old, "x");
    expect(m.get("t1")).toMatchObject({ match: "window" });
  });

  it("a request-id match whose line names ANOTHER session is not a join (and is not retried by the window)", () => {
    const l = P(line("model=a status=200 request_id=req_A session_id=OTHER") + "\n" + line("model=a status=200", "2026-11-29T00:00:10-0800")).lines;
    expect(joinTurns([turn("t1", "2026-11-29T08:00:10.500Z", "req_A")], l, "mine").size).toBe(0);
    expect(joinTurns([turn("t1", "2026-11-29T08:00:10.500Z", "req_A")], l, "OTHER").get("t1")).toMatchObject({ match: "exact" });
  });

  it("a line consumed by an exact match is not available to the window", () => {
    const l = P(line("model=a status=200 request_id=req_1", "2026-11-29T00:00:10-0800")).lines;
    const m = joinTurns([turn("t1", "2026-11-29T08:00:10.500Z", "req_1"), turn("t2", "2026-11-29T08:00:10.600Z")], l, "x");
    expect(m.get("t1")).toMatchObject({ match: "exact" });
    expect(m.has("t2")).toBe(false);
  });
});

describe("joinTurns Tier 2: strict unique window", () => {
  const mk = (rest: string, ts = "2026-11-29T00:00:10-0800"): ProxyLine[] => P(line(rest, ts)).lines;

  it("matches inside [E, E+2s) and not outside", () => {
    const l = mk("model=a status=200");
    const at = (iso: string) => joinTurns([turn("t", iso)], l, "x").has("t");
    expect(at("2026-11-29T08:00:10.000Z")).toBe(true); // d = 0
    expect(at("2026-11-29T08:00:11.999Z")).toBe(true);
    expect(at("2026-11-29T08:00:12.000Z")).toBe(false); // d = 2000
    expect(at("2026-11-29T08:00:09.999Z")).toBe(false); // d < 0
  });

  it("a tie is unattributed: two lines for one turn", () => {
    const l = P(
      [line("model=a status=200", "2026-11-29T00:00:10-0800"), line("model=a status=200", "2026-11-29T00:00:10-0800")].join("\n"),
    ).lines;
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], l, "x").size).toBe(0);
  });

  it("a tie is unattributed: two turns for one line", () => {
    const l = mk("model=a status=200");
    const m = joinTurns([turn("t1", "2026-11-29T08:00:10.200Z"), turn("t2", "2026-11-29T08:00:10.800Z")], l, "x");
    expect(m.size).toBe(0);
  });

  it("filters by session_id when the line has one (other session excluded; id-less lines allowed)", () => {
    const other = mk("model=a status=200 request_id=- session_id=other");
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], other, "mine").size).toBe(0);
    const mine = mk("model=a status=200 request_id=- session_id=mine");
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], mine, "mine").size).toBe(1);
    const none = mk("model=a status=200 request_id=- session_id=-");
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], none, "mine").size).toBe(1);
  });

  it("only successful POST /v1/messages lines can be turns", () => {
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], mk("model=a status=502"), "x").size).toBe(0);
    const health = P("2026-11-29T00:00:10-0800 GET /health model=- status=200").lines;
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], health, "x").size).toBe(0);
    const ct = P("2026-11-29T00:00:10-0800 POST /v1/messages/count_tokens model=a status=200").lines;
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z")], ct, "x").size).toBe(0);
  });
});

describe("loadProxyLog: mtime cache", () => {
  it("re-reads only when mtime or size changes; unreadable is null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rx-proxylog-cache-"));
    try {
      clearProxyLogCache();
      const f = join(dir, "proxy.log");
      writeFileSync(f, line("model=a status=200") + "\n");
      const t0 = new Date("2026-11-29T01:00:00Z");
      utimesSync(f, t0, t0);
      const a = await loadProxyLog(f);
      const b = await loadProxyLog(f);
      expect(b).toBe(a); // same object: served from cache
      writeFileSync(f, line("model=a status=200") + "\n" + line("model=b status=200") + "\n");
      utimesSync(f, new Date("2026-11-29T02:00:00Z"), new Date("2026-11-29T02:00:00Z"));
      const c = await loadProxyLog(f);
      expect(c).not.toBe(a);
      expect(c!.lines).toHaveLength(2);
      expect(await loadProxyLog(join(dir, "missing.log"))).toBeNull();
      expect(await loadProxyLog(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("read model with a proxy log (B5)", () => {
  const withSession = async (
    transcript: string,
    sid: string,
    log: string,
    fn: (root: string, logPath: string) => Promise<void>,
  ): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "rx-b5-"));
    try {
      mkdirSync(join(root, "-p"), { recursive: true });
      copyFileSync(join(fixDir, transcript), join(root, "-p", `${sid}.jsonl`));
      const logPath = join(root, "proxy.log");
      writeFileSync(logPath, log);
      await fn(root, logPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("K1 log: exact, repoint, fallback, window, unattributed and a mislabel are told apart", async () => {
    await withSession("proxy-k1.jsonl", S, fx("proxy-k1.log"), async (root, logPath) => {
      const tl = await buildRunTimeline(null, S, { projectsDir: root, proxyLogPath: logPath, now: NOW, inDocker: false });
      const r = tl.turns.map((t) => t.routing);
      expect(r.map((x) => [x.reason, x.match])).toEqual([
        ["proxy_plain", "exact"], // K01 Claude passthrough
        ["proxy_plain", "exact"], // K02 provider
        ["repoint", "exact"], // K03
        ["fallback", "exact"], // K04
        ["proxy_plain", "window"], // K05 old-style line, no ids
        ["unattributed", null], // K06 no log line
        ["proxy_plain", "exact"], // K07
      ]);
      expect(r[2]).toMatchObject({
        requested: "kimi-k2-fireworks/accounts/fireworks/models/kimi-k2p7-code",
        answered: "claude-sonnet-4-6",
      });
      expect(r[2]!.flags).toContain("guard=main_loop_repoint:claude-sonnet-4-6");
      expect(r[3]).toMatchObject({ requested: "kimi-k2-fireworks", answered: "accounts/fireworks/models/glm-5p2" });
      expect(r[3]!.flags).toEqual(expect.arrayContaining(["outage=kimi-k2-fireworks:timeout", "fallback_from=kimi-k2-fireworks"]));
      expect(r[4]!.flags).toContain("upstream_request_id_rejected=1");
      // LABEL TRUTH: transcript says haiku answered K07, the proxy says kimi: flagged and counted.
      expect(r[6]!.answered).toBe("claude-haiku-4-5");
      expect(r[6]!.flags).toContain("answered_mismatch:accounts/fireworks/models/kimi-k2p7-code");
      expect(tl.quality.audit.mislabelledModels).toBe(1);
      expect(tl.attribution).toEqual({ matchedExact: 5, matchedWindow: 1, unattributed: 1, noProxyLog: 0, notes: [] });
      expect(tl.mode).toBe("proxy_subagents"); // guard=main_loop_repoint evidence
      expect(r.every((x) => x.reason !== "no_proxy_log")).toBe(true);
    });
  });

  it("T0 capture 3 data: window matches, whole-session lane from main-loop turns answered by the provider", async () => {
    const sid = "811adf4a-8920-4b3f-baca-757481febce0";
    await withSession("proxy-t0-3.jsonl", sid, fx("proxy-t0-3.log"), async (root, logPath) => {
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, proxyLogPath: logPath, now: NOW, inDocker: false });
      expect(tl.turns.map((t) => [t.routing.reason, t.routing.match])).toEqual([
        ["proxy_plain", "window"],
        ["proxy_plain", "window"],
        ["proxy_plain", "window"],
      ]);
      expect(tl.attribution).toEqual({ matchedExact: 0, matchedWindow: 3, unattributed: 0, noProxyLog: 0, notes: [] });
      expect(tl.mode).toBe("proxy_whole_session");
      expect(tl.quality.audit.mislabelledModels).toBe(0); // proxy's bare id == transcript model
    });
  });

  it("Docker: the host proxy log is not used, reason is no_proxy_log", async () => {
    await withSession("proxy-k1.jsonl", S, fx("proxy-k1.log"), async (root, logPath) => {
      const tl = await buildRunTimeline(null, S, { projectsDir: root, proxyLogPath: logPath, now: NOW, inDocker: true });
      expect(tl.turns.every((t) => t.routing.reason === "no_proxy_log" && t.routing.match === null)).toBe(true);
      expect(tl.attribution.noProxyLog).toBe(7);
      expect(tl.mode).toBe("unknown"); // no proxy evidence and non-Claude ids present: never "direct"/"plain"
    });
  });

  it("capture 5 eval cell: the arth.experiment label parses, the main loop on the arm model is not flagged", async () => {
    const tag = "eval:rung0:rung0-fix-nullguard:cand-qwen38:qwen3.8-27b:1";
    expect(parseEvalTag(tag)).toBe("cand-qwen38:qwen3.8-27b");
    const sid = "00000000-0000-4000-8000-000000000030";
    await withSession("eval-arm-capture5.jsonl", sid, "", async (root) => {
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, evalLabel: "cand-qwen38:qwen3.8-27b", now: NOW });
      expect(tl.mode).toBe("eval_arm");
      expect(tl.evalArm).toEqual({ tag: "cand-qwen38:qwen3.8-27b", armSpec: "cand-qwen38:qwen3.8-27b", mainLoopOnClaude: false });
      expect(tl.turns.every((t) => t.provider === "local" && t.cost.kind === "local0")).toBe(true);
      expect(tl.quality.audit.mislabelledModels).toBe(0);
    });
  });

  it("an empty readable log: everything unattributed, lane unknown", async () => {
    await withSession("proxy-k1.jsonl", S, "", async (root, logPath) => {
      const tl = await buildRunTimeline(null, S, { projectsDir: root, proxyLogPath: logPath, now: NOW, inDocker: false });
      expect(tl.turns.every((t) => t.routing.reason === "unattributed")).toBe(true);
      expect(tl.mode).toBe("proxy_lane_unknown");
    });
  });

  it("the start line decides the lane when no turn proves it", async () => {
    const log = "2026-11-29T00:00:00-0800 start version=0.1.0 bind=127.0.0.1:1 subagents_only=True\n";
    await withSession("proxy-k1.jsonl", S, log, async (root, logPath) => {
      const tl = await buildRunTimeline(null, S, { projectsDir: root, proxyLogPath: logPath, now: NOW, inDocker: false });
      expect(tl.mode).toBe("proxy_subagents");
    });
  });
});

// ─── Phase 2+3 red-team regressions ───────────────────────────────────────────

const withDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "rx-rt-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("A2/A3: Tier 2 is session- and model-scoped, and a window match is never a mislabel", () => {
  const logText = (rest: string, ts = "2026-11-29T00:00:10-0800"): string => line(rest, ts) + "\n";
  const tl = (turnModel: string, logRest: string, sessionId = "mine") => {
    const first = extractTurns(fx("old-no-split.jsonl")).turns[0]!;
    const t = { ...first, model: turnModel, tsFirst: "2026-11-29T08:00:09.000Z", tsLast: "2026-11-29T08:00:10.500Z", requestId: null };
    return buildTimelineFromTranscripts({
      sessionId,
      transcripts: [{ path: "x", text: JSON.stringify({ type: "assistant", uuid: "u", parentUuid: null, timestamp: t.tsLast, isSidechain: false, message: { id: t.messageId, model: t.model, content: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + "\n", mtimeMs: 0 }],
      now: NOW,
      proxyLog: P(logText(logRest)),
    });
  };

  it("another session's id-less line with a DIFFERENT model is not attributed, and is not reported as a mislabel", () => {
    const r = tl("qwen3.8-27b", "model=claude-haiku-4-5 upstream=anthropic");
    expect(r.turns[0]!.routing).toMatchObject({ reason: "unattributed", match: null });
    expect(r.quality.audit.mislabelledModels).toBe(0);
    expect(r.attribution).toMatchObject({ matchedWindow: 0, unattributed: 1 });
  });

  it("a line with a session id joins only that session", () => {
    expect(tl("claude-haiku-4-5", "model=claude-haiku-4-5 session_id=someone-else").turns[0]!.routing.match).toBeNull();
    const own = tl("claude-haiku-4-5", "model=claude-haiku-4-5 session_id=mine").turns[0]!.routing;
    expect(own).toMatchObject({ reason: "proxy_plain", match: "window" });
    expect(own.flags).not.toContain("window, no session id");
  });

  it("an id-less, session-less line may join only with a model match, and is flagged 'window, no session id'", () => {
    const r = tl("claude-haiku-4-5", "model=claude-haiku-4-5").turns[0]!.routing;
    expect(r).toMatchObject({ reason: "proxy_plain", match: "window" });
    expect(r.flags).toContain("window, no session id");
  });

  it("a window match can never carry answered_mismatch (the models agreed by construction)", () => {
    const r = tl("claude-haiku-4-5", "model=claude-haiku-4-5").turns[0]!;
    expect(r.routing.flags.some((f) => f.startsWith("answered_mismatch"))).toBe(false);
  });

  it("the model disambiguates what a time window alone cannot", () => {
    const l = P([line("model=a status=200"), line("model=b status=200")].join("\n")).lines;
    expect(joinTurns([turn("t", "2026-11-29T08:00:10.500Z", null, "b")], l, "x").get("t")!.line.model).toBe("b");
  });
});

describe("A4: lane evidence is bounded to the session's own time span", () => {
  const base = "2026-11-29T";
  const startLine = (hhmmssLocal: string, so: "True" | "False") => `${base}${hhmmssLocal}-0800 start version=0.1.0 bind=127.0.0.1:1 subagents_only=${so}\n`;
  const sessionAt = (isoStart: string, sid: string, log: string) => {
    const t0 = Date.parse(isoStart);
    const mk = (i: number, id: string) =>
      JSON.stringify({ type: "assistant", uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null, timestamp: new Date(t0 + i * 1000).toISOString(), isSidechain: false, message: { id, model: "claude-haiku-4-5", content: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    return buildTimelineFromTranscripts({
      sessionId: sid,
      transcripts: [{ path: "x", text: [mk(0, "m1"), mk(1, "m2")].join("\n") + "\n", mtimeMs: 0 }],
      now: NOW,
      proxyLog: P(log),
    });
  };

  it("uses the latest start line AT OR BEFORE the first turn, not the last start in the log", () => {
    const log = startLine("00:00:00", "True") + startLine("05:00:00", "False"); // 08:00Z True, 13:00Z False
    expect(sessionAt("2026-11-29T09:30:00Z", "s", log).mode).toBe("proxy_subagents");
    expect(sessionAt("2026-11-29T14:00:00Z", "s", log).mode).toBe("proxy_whole_session");
  });

  it("a session that ran before any start line has no lane evidence: proxy_lane_unknown", () => {
    const log = startLine("00:00:00", "True") + startLine("05:00:00", "False");
    expect(sessionAt("2026-11-29T02:00:00Z", "s", log).mode).toBe("proxy_lane_unknown");
  });

  it("a repoint line of the same session id OUTSIDE its time span is not evidence", () => {
    const outside = line("model=p/x upstream=anthropic session_id=s guard=main_loop_repoint:claude-sonnet-4-6", `${base}20:00:00-0800`) + "\n";
    const log = startLine("00:00:00", "False") + outside;
    expect(sessionAt("2026-11-29T09:30:00Z", "s", log).mode).toBe("proxy_whole_session");
  });
});

describe("A5: canonical-tail parsing defeats forged keys in unsanitised (old-proxy) lines", () => {
  it("a client-controlled model with embedded request_id=/session_id=/status=/bytes_out= forges nothing", () => {
    const forged =
      "2026-11-29T00:00:10-0800 POST /v1/messages model=x request_id=req_forged session_id=other status=502 bytes_out=99 guard=main_loop_repoint:evil " +
      "upstream=anthropic status=200 duration_ms=5 bytes_in=1 bytes_out=2 inline_system_folded=1\n";
    const l = P(forged).lines[0]!;
    expect(l.requestId).toBeNull();
    expect(l.sessionId).toBeNull();
    expect(l.status).toBe(200);
    expect(l.upstream).toBe("anthropic");
    expect(l.durationMs).toBe(5);
    expect(l.flags).toEqual(["inline_system_folded=1"]); // the forged guard flag never becomes a flag
    expect(l.model).toContain("req_forged"); // it is just model text
  });

  it("a K1 line still reads request_id/session_id from after the last bytes_out", () => {
    const l = P(line("model=m status=200 request_id=req_real session_id=mine")).lines[0]!;
    expect(l).toMatchObject({ requestId: "req_real", sessionId: "mine" });
  });

  it("a line whose canonical tail is incomplete is ignored, not guessed", () => {
    const p = P("2026-11-29T00:00:10-0800 POST /v1/messages model=x status=200 request_id=req_x\n");
    expect(p.lines).toEqual([]);
    expect(p.ignored).toBe(1);
  });
});

describe("A15: only newline-terminated lines count", () => {
  it("a half-written last line is ignored until it completes", () => {
    const whole = line("model=a status=200", "2026-11-29T00:00:10-0800") + "\n";
    const partial = line("model=a status=200", "2026-11-29T00:00:20-0800").slice(0, 70);
    expect(parseProxyLog(whole + partial).lines).toHaveLength(1);
    expect(parseProxyLog(whole + line("model=a status=200", "2026-11-29T00:00:20-0800") + "\n").lines).toHaveLength(2);
    expect(parseProxyLog(partial).lines).toHaveLength(0);
    expect(parseProxyLog("").lines).toHaveLength(0);
  });
});

describe("A6: sorted lines, binary-searched join, 64 MB read cap", () => {
  it("lines come back sorted by end time even if the file is not", () => {
    const text = [line("model=a status=200", "2026-11-29T00:00:30-0800"), line("model=a status=200", "2026-11-29T00:00:10-0800")].join("\n") + "\n";
    expect(parseProxyLog(text).lines.map((l) => l.endMs)).toEqual([Date.parse("2026-11-29T08:00:10Z"), Date.parse("2026-11-29T08:00:30Z")]);
  });

  it("300k lines x 3,000 turns joins in well under a second, and every turn is matched", () => {
    const base = Date.UTC(2026, 10, 1, 0, 0, 0);
    const fmt = (ms: number): string => new Date(ms).toISOString().slice(0, 19) + "+0000";
    const rows: string[] = [];
    for (let i = 0; i < 300_000; i++) rows.push(`${fmt(base + i * 5000)} POST /v1/messages model=m/x upstream=u status=200 duration_ms=5 bytes_in=1 bytes_out=2 request_id=- session_id=-`);
    const log = parseProxyLog(rows.join("\n") + "\n");
    const turns = Array.from({ length: 3000 }, (_, i) => ({ messageId: `m${i}`, requestId: null, model: "x", tsLastMs: base + i * 100 * 5000 + 500 }));
    const t0 = performance.now();
    const m = joinTurns(turns, log.lines, "s");
    const ms = performance.now() - t0;
    expect(m.size).toBe(3000);
    expect(ms).toBeLessThan(500); // was ~2.2 s with the linear scan
  });

  it("a log over 64 MiB is read from its last 64 MiB only and says so, in the model's attribution notes", async () => {
    await withDir(async (dir) => {
      const f = join(dir, "proxy.log");
      const one = (i: number): string => `2026-11-29T00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}-0800 POST /v1/messages model=cand/q upstream=cand status=200 duration_ms=5 bytes_in=1 bytes_out=2 request_id=req_${i} session_id=s-big pad=${"x".repeat(60)}\n`;
      const chunk: string[] = [];
      let bytes = 0;
      let n = 0;
      while (bytes <= MAX_PROXY_LOG_BYTES + 1_000_000) {
        const l = one(n++);
        chunk.push(l);
        bytes += l.length;
      }
      writeFileSync(f, chunk.join(""));
      clearProxyLogCache();
      const p = (await loadProxyLog(f))!;
      expect(p.truncated).toBe(true);
      expect(p.lines.length).toBeGreaterThan(0);
      expect(p.lines.length).toBeLessThan(n);
      expect(p.lines.every((l) => l.requestId !== null)).toBe(true); // the partial first line was dropped, not parsed
      expect(p.lines.some((l) => l.requestId === `req_${n - 1}`)).toBe(true); // the tail of the file is kept
      // the same note reaches the read model
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, "old-no-split.jsonl"), join(dir, "-p", "big-sess.jsonl"));
      const tl = await buildRunTimeline(null, "big-sess", { projectsDir: dir, proxyLogPath: f, inDocker: false, now: NOW });
      expect(tl.attribution.notes).toEqual(["proxy log truncated to last 64 MB"]);
      clearProxyLogCache();
    });
  });
});

describe("A10: model comparison is normalised on both sides", () => {
  it("normalizeModelId: last path segment, trailing -YYYYMMDD stripped, K1 sanitizer applied", () => {
    expect(normalizeModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(normalizeModelId("accounts/fireworks/models/kimi-k2p7-code")).toBe("kimi-k2p7-code");
    expect(normalizeModelId("kimi-k2-fireworks/accounts/fireworks/models/kimi-k2p7-code")).toBe("kimi-k2p7-code");
    expect(normalizeModelId("weird[model]")).toBe(normalizeModelId("weird_model_"));
    expect(normalizeModelId("claude-opus-5")).toBe("claude-opus-5");
  });

  const exact = (answeredByProxy: string, transcriptModel: string) => {
    const t = extractTurns(fx("old-no-split.jsonl")).turns[0]!;
    const text =
      JSON.stringify({ type: "assistant", uuid: "u", parentUuid: null, timestamp: "2026-11-29T08:00:10.500Z", requestId: "req_n", isSidechain: false, message: { id: "m", model: transcriptModel, content: [], usage: { input_tokens: t.input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + "\n";
    return buildTimelineFromTranscripts({
      sessionId: "s",
      transcripts: [{ path: "x", text, mtimeMs: 0 }],
      now: NOW,
      proxyLog: P(line(`model=${answeredByProxy} upstream=anthropic request_id=req_n session_id=s`)),
    }).turns[0]!.routing.flags;
  };

  it("no false mismatch: alias pin vs dated id, sanitised characters, multi-segment prefixes", () => {
    for (const [proxy, transcript] of [
      ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
      ["weird_model_", "weird[model]"],
      ["prov/accounts/fireworks/models/kimi-k2p7-code", "accounts/fireworks/models/kimi-k2p7-code"],
      ["claude-haiku-4-5", "claude-haiku-4-5"],
    ] as const) {
      expect(exact(proxy, transcript).some((f) => f.startsWith("answered_mismatch")), `${proxy} vs ${transcript}`).toBe(false);
    }
  });

  it("a real mismatch on an EXACT match is still flagged", () => {
    expect(exact("claude-haiku-4-5", "claude-sonnet-4-6").some((f) => f.startsWith("answered_mismatch"))).toBe(true);
  });
});
