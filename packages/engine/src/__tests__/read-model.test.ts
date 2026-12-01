import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RATE_CARD_DATE, RATE_CARD_VERSION } from "@arth/shared";
import type { EngineDb } from "../state/db.js";
import { extractTurns } from "../run-explorer/extract-turns.js";
import { defaultProjectsDir, findLatestSessionId, timelineProjectsDir, watcherProjectsDir } from "../run-explorer/transcript-files.js";
import {
  buildRunTimeline,
  buildTimelineFromTranscripts,
  parseEvalTag,
  sessionExists,
  LIVE_WINDOW_MS,
  type TimelineInput,
} from "../run-explorer/read-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "fixtures", "run-explorer");
const fx = (name: string, mtimeMs = 0): { path: string; text: string; mtimeMs: number } => ({
  path: name,
  text: readFileSync(join(fixDir, name), "utf8"),
  mtimeMs,
});
const NOW = new Date("2026-11-29T00:00:00Z");

function build(files: string[], extra: Partial<TimelineInput> = {}) {
  return buildTimelineFromTranscripts({
    sessionId: "s1",
    transcripts: files.map((f) => fx(f)),
    now: NOW,
    ...extra,
  });
}

describe("read model: plain Claude session (multi-model)", () => {
  const tl = build(["plain-multiline.jsonl"]);

  it("one row per message.id with 1-based index and answered model", () => {
    expect(tl.turns.map((t) => [t.index, t.messageId, t.model])).toEqual([
      [1, "msg_A01", "claude-opus-4-7"],
      [2, "msg_A02", "claude-haiku-4-5"],
      [3, "msg_A03", "claude-sonnet-4-6"],
    ]);
  });

  it("is plain mode with rate version/date and list-price labelled costs", () => {
    expect(tl.mode).toBe("plain");
    expect(tl.rateVersion).toBe(RATE_CARD_VERSION);
    expect(tl.rateDate).toBe(RATE_CARD_DATE);
    for (const t of tl.turns) {
      expect(t.cost).toMatchObject({ kind: "usd", label: "list_price_estimate_not_billed" });
    }
  });

  it("per-model costs sum to the session total (SC-2)", () => {
    expect(tl.models.map((m) => m.model).sort()).toEqual([
      "claude-haiku-4-5",
      "claude-opus-4-7",
      "claude-sonnet-4-6",
    ]);
    const sum = tl.models.reduce((s, m) => s + (m.cost.kind === "usd" ? m.cost.usd : NaN), 0);
    expect(tl.total.kind).toBe("usd");
    expect(sum).toBeCloseTo(tl.total.kind === "usd" ? tl.total.usd : -1, 12);
    expect(tl.totalPartial).toBe(false);
  });

  it("cache hit % = cacheRead / (input + cacheRead + cacheCreation)", () => {
    // turn 1: 2000 / (100 + 2000 + 3000)
    expect(tl.turns[0]!.cacheHitPct).toBe(39.2);
    // turn 2: 0 cacheRead
    expect(tl.turns[1]!.cacheHitPct).toBe(0);
  });

  it("carries the verbatim trace line and null when absent (EC-14)", () => {
    expect(tl.turns[0]!.routing.traceLine).toContain("\u{1F500} Routing:");
    expect(tl.turns[1]!.routing.traceLine).toBeNull();
  });

  it("is a clean state: not first run, nothing unregistered, audit clean", () => {
    expect(tl.firstRun).toBe(false);
    expect(tl.unregisteredModels).toEqual([]);
    expect(tl.quality.audit).toEqual({
      mislabelledModels: 0,
      staleRate: false,
      missingTurns: 0,
      unrecognizedLines: 0,
      apiErrorLines: 1, // the fixture carries one synthetic (CC-inserted) line
      usageDisagreements: 0,
      cacheAnomalies: 0,
    });
  });
});

describe("read model: degraded states (SC-17)", () => {
  it("EC-4 no proxy log: reason no_proxy_log, answered = transcript model, nothing guessed", () => {
    const tl = build(["plain-multiline.jsonl"]);
    for (const t of tl.turns) {
      expect(t.routing).toMatchObject({
        reason: "no_proxy_log",
        answered: t.model,
        requested: null,
        flags: [],
        match: null,
      });
    }
    expect(tl.attribution).toEqual({ matchedExact: 0, matchedWindow: 0, unattributed: 0, noProxyLog: 3, notes: [] });
  });

  it("proxy log configured but join not built: unattributed + proxy_lane_unknown", () => {
    const tl = build(["plain-multiline.jsonl"], { proxyLogPath: "/nonexistent/proxy.log" });
    expect(tl.mode).toBe("proxy_lane_unknown");
    expect(tl.turns.every((t) => t.routing.reason === "unattributed")).toBe(true);
    expect(tl.attribution).toEqual({ matchedExact: 0, matchedWindow: 0, unattributed: 3, noProxyLog: 0, notes: [] });
  });

  it("EC-5 logs exporter off: latency na, logsExporter off, no zero, error null", () => {
    const tl = build(["plain-multiline.jsonl"]);
    expect(tl.logsExporter).toBe("off");
    for (const t of tl.turns) {
      expect(t.latency).toEqual({ kind: "na", reason: "logs_exporter_off" });
      expect(t.error).toBeNull();
    }
  });

  it("EC-12 / not-yet-linked sources are labelled gaps", () => {
    const tl = build(["plain-multiline.jsonl"]);
    expect(tl.gaps).toMatchObject({
      router: "not_yet_linked",
      decisions: "not_yet_linked",
      memory: "not_yet_linked",
      nexus: "not_yet_linked",
      phase: "not_yet_linked",
      quality: "not_yet_linked",
    });
  });

  it("first run: no transcripts -> firstRun true, empty, unknown mode, na total, no crash", () => {
    const tl = build([]);
    expect(tl.firstRun).toBe(true);
    expect(tl.mode).toBe("unknown");
    expect(tl.turns).toEqual([]);
    expect(tl.total).toEqual({ kind: "na", reason: "no_turns" });
    expect(tl.live).toBe(false);
  });

  it("malformed file: bad lines surface as missingTurns, good turns still render", () => {
    const tl = build(["malformed.jsonl"]);
    expect(tl.turns.map((t) => t.messageId)).toEqual(["msg_F01", "msg_F05"]);
    // 3 unrecognized assistant lines (missing usage / invalid usage / missing ts) + 1 chain break
    expect(tl.quality.audit.missingTurns).toBe(4);
  });
});

describe("read model: direct mode and cost truth (SC-23, EC-3)", () => {
  const tl = build(["direct-local.jsonl"]);

  it("REVIEW-3: no evidence of a direct endpoint => mode unknown (never 'direct'); model verbatim, local0", () => {
    // TODO(Phase 2/4): "direct" only from the api_request event's anthropic.custom_base_url.
    expect(tl.mode).toBe("unknown");
    const local = tl.turns[0]!;
    expect(local.model).toBe("qwen3-coder-30b-a3b");
    expect(local.provider).toBe("local");
    expect(local.cost).toEqual({ kind: "local0" });
    expect(local.routing.reason).toBe("no_proxy_log");
  });

  it("Fireworks is an estimate from exact tokens, not the exporter fallback", () => {
    const fw = tl.turns[1]!;
    expect(fw.provider).toBe("fireworks");
    expect(fw.cost).toMatchObject({ kind: "usd", label: "estimate" });
    if (fw.cost.kind === "usd") {
      expect(fw.cost.usd).toBeCloseTo((2000 * 0.95 + 1500 * 0.19 + 200 * 4.0) / 1e6, 12);
    }
  });

  it("unregistered ids list as price unknown and make the total partial", () => {
    const u = build(["unregistered-models.jsonl"]);
    expect(u.unregisteredModels).toEqual(["mystery-model-x"]);
    const unknownTurns = u.turns.filter((t) => t.provider === "unknown");
    expect(unknownTurns).toHaveLength(1);
    for (const t of unknownTurns) {
      expect(t.cost).toEqual({ kind: "unknown", reason: "unregistered_model" });
    }
    expect(u.totalPartial).toBe(true);
    expect(u.total).toMatchObject({ kind: "usd" }); // sums usd only (the Claude turns)
    expect(u.quality.audit.staleRate).toBe(true); // any unregistered id
    expect(u.mode).toBe("unknown"); // mystery-model-x is not a claude- id and nothing proves a direct endpoint
  });
});

describe("read model: eval arm (EC-2, SC-15)", () => {
  it("main loop on Claude is flagged, split on '+', audit counts the mislabelled turns", () => {
    const tl = build(["eval-arm-main-on-claude.jsonl", "eval-arm-sidechain.jsonl"], {
      evalLabel: "qwen-lmstudio+bare-claude",
    });
    expect(tl.mode).toBe("eval_arm");
    expect(tl.evalArm).toEqual({
      tag: "qwen-lmstudio+bare-claude",
      armSpec: "qwen-lmstudio",
      mainLoopOnClaude: true,
    });
    expect(tl.quality.audit.mislabelledModels).toBe(3);
    expect(tl.turns.filter((t) => t.isSidechain)).toHaveLength(1);
  });

  it("majority rule: sidechain turns do not decide; healthy arm is not flagged", () => {
    const tl = build(["eval-arm-main-on-arm.jsonl"], { evalLabel: "qwen-lmstudio" });
    expect(tl.evalArm).toEqual({ tag: "qwen-lmstudio", armSpec: "qwen-lmstudio", mainLoopOnClaude: false });
    expect(tl.quality.audit.mislabelledModels).toBe(0);
  });

  it("no label -> evalArm null", () => {
    expect(build(["eval-arm-main-on-arm.jsonl"]).evalArm).toBeNull();
  });
});

describe("read model: sources merged", () => {
  it("subagent turns merge after the main transcript by time; duplicates by id are dropped", () => {
    const tl = build(["plain-multiline.jsonl", "subagent.jsonl", "subagent.jsonl"]);
    expect(tl.turns).toHaveLength(5);
    expect(tl.turns.filter((t) => t.isSidechain).map((t) => t.messageId)).toEqual(["msg_C01", "msg_C02"]);
    const times = tl.turns.map((t) => Date.parse(t.tsFirst));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(tl.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5]);
  });

  it("old transcript without split still prices (total-only) and keeps null split", () => {
    const tl = build(["old-no-split.jsonl"]);
    expect(tl.turns[0]!.tokens.cacheWrite5m).toBeNull();
    expect(tl.turns[0]!.cost.kind).toBe("usd");
  });
});

describe("read model: phase, quality linkage, live", () => {
  it("phase = latest skillName span started before the turn; none -> null", () => {
    const tl = build(["plain-multiline.jsonl"], {
      phaseSpans: [
        { skillName: "planning", startMs: Date.parse("2026-11-01T10:00:00.000Z") },
        { skillName: "implement", startMs: Date.parse("2026-11-01T10:00:09.500Z") },
      ],
    });
    expect(tl.turns.map((t) => t.phase)).toEqual(["planning", "planning", "implement"]);
    expect(tl.gaps.phase).toBeUndefined();
  });

  it("empty span list is still a phase gap", () => {
    expect(build(["plain-multiline.jsonl"], { phaseSpans: [] }).gaps.phase).toBe("not_yet_linked");
  });

  it("recorded verdicts render; missing fields are not_recorded (SC-12)", () => {
    const tl = build(["plain-multiline.jsonl"], {
      recorded: { outcome: "completed", tests: "completed", reviewVerdict: null },
    });
    expect(tl.quality).toMatchObject({ outcome: "completed", tests: "completed", reviewVerdict: "not_recorded" });
    expect(tl.gaps.quality).toBeUndefined();
  });

  it("no run linkage -> all not_recorded and gaps.quality", () => {
    const tl = build(["plain-multiline.jsonl"], { recorded: null });
    expect(tl.quality).toMatchObject({ outcome: "not_recorded", tests: "not_recorded", reviewVerdict: "not_recorded" });
    expect(tl.gaps.quality).toBe("not_yet_linked");
  });

  it("stale rate card flagged by age", () => {
    const tl = buildTimelineFromTranscripts({
      sessionId: "s1",
      transcripts: [fx("plain-multiline.jsonl")],
      now: new Date("2027-12-01T00:00:00Z"),
    });
    expect(tl.quality.audit.staleRate).toBe(true);
  });

  it("live only when the newest transcript is within the live window", () => {
    const mk = (ageMs: number) =>
      buildTimelineFromTranscripts({
        sessionId: "s1",
        transcripts: [fx("plain-multiline.jsonl", NOW.getTime() - ageMs)],
        now: NOW,
      }).live;
    expect(mk(1000)).toBe(true);
    expect(mk(LIVE_WINDOW_MS + 1)).toBe(false);
  });
});

describe("read model: no zero-for-missing and no body text", () => {
  it("serialised timeline holds no message bodies", () => {
    const s = JSON.stringify(build(["plain-multiline.jsonl"]));
    expect(s).not.toContain("hello");
    expect(s).not.toContain("interrupted");
  });
});

describe("buildRunTimeline (filesystem entry point, db=null)", () => {
  it("finds main + subagent transcripts under a projects dir and degrades DB-backed fields", async () => {
    const root = mkdtempSync(join(tmpdir(), "rx-readmodel-"));
    try {
      const sid = "00000000-0000-4000-8000-000000000001";
      const proj = join(root, "-work-project");
      mkdirSync(join(proj, sid, "subagents"), { recursive: true });
      writeFileSync(join(proj, `${sid}.jsonl`), readFileSync(join(fixDir, "plain-multiline.jsonl")));
      writeFileSync(join(proj, sid, "subagents", "agent-a0000001.jsonl"), readFileSync(join(fixDir, "subagent.jsonl")));
      const old = new Date(NOW.getTime() - 3_600_000);
      utimesSync(join(proj, `${sid}.jsonl`), old, old);
      utimesSync(join(proj, sid, "subagents", "agent-a0000001.jsonl"), old, old);
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, now: NOW });
      expect(tl.sessionId).toBe(sid);
      expect(tl.turns).toHaveLength(5);
      expect(tl.live).toBe(false);
      expect(tl.firstRun).toBe(false); // null db with JSONL turns is not "no data"
      expect(tl.quality.outcome).toBe("not_recorded");
      expect(tl.gaps.phase).toBe("not_yet_linked");
      expect(tl.gaps.quality).toBe("not_yet_linked");
      const none = await buildRunTimeline(null, "nope-id", { projectsDir: root, now: NOW });
      expect(none.firstRun).toBe(true);
      const traversal = await buildRunTimeline(null, "../etc/passwd", { projectsDir: root, now: NOW });
      expect(traversal.firstRun).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("SC-21 guard: run-explorer code never uses MODEL_COSTS or `?? 0`", () => {
  it("scans src/run-explorer/*.ts", () => {
    const dir = join(here, "..", "run-explorer");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/MODEL_COSTS/);
      expect(src, f).not.toMatch(/\?\?\s*0\b/);
    }
  });
});

describe("B6b: turn_facts source (pure core)", () => {
  const all = extractTurns(fx("plain-multiline.jsonl").text).turns;

  it("persisted facts are the turns; transcript ids absent from facts count as missing", () => {
    const tl = build(["plain-multiline.jsonl"], { turnFacts: all.slice(0, 1) });
    expect(tl.turns.map((t) => t.messageId)).toEqual(["msg_A01"]);
    expect(tl.quality.audit.missingTurns).toBe(2);
  });

  it("complete facts => identical to the JSONL timeline", () => {
    const viaFacts = build(["plain-multiline.jsonl"], { turnFacts: all });
    const viaJsonl = build(["plain-multiline.jsonl"]);
    expect(viaFacts.turns).toEqual(viaJsonl.turns);
    expect(viaFacts.quality.audit.missingTurns).toBe(0);
  });

  it("empty or null facts fall back to the JSONL", () => {
    expect(build(["plain-multiline.jsonl"], { turnFacts: [] }).turns).toHaveLength(3);
    expect(build(["plain-multiline.jsonl"], { turnFacts: null }).turns).toHaveLength(3);
  });

  it("facts without any transcript still render (transcript pruned)", () => {
    const tl = build([], { turnFacts: all });
    expect(tl.turns).toHaveLength(3);
    expect(tl.firstRun).toBe(false);
    expect(tl.live).toBe(false);
  });
});

describe("B6b: db failure degrades to the JSONL (never throws, never 'no data')", () => {
  it("a db whose queries all throw still yields the transcript timeline", async () => {
    const boom = (): never => {
      throw new Error("db down");
    };
    const brokenDb = { select: boom, insert: boom, selectDistinct: boom, execute: boom } as unknown as EngineDb;
    const root = mkdtempSync(join(tmpdir(), "rx-broken-db-"));
    try {
      const sid = "00000000-0000-4000-8000-000000000002";
      mkdirSync(join(root, "-p"), { recursive: true });
      writeFileSync(join(root, "-p", `${sid}.jsonl`), readFileSync(join(fixDir, "old-no-split.jsonl")));
      const tl = await buildRunTimeline(brokenDb, sid, { projectsDir: root, now: NOW });
      expect(tl.turns).toHaveLength(2);
      expect(tl.firstRun).toBe(false);
      expect(tl.evalArm).toBeNull();
      // A9: a failed store is surfaced as a notice, never silent
      expect(tl.notices.some((n) => n.startsWith("turn facts could not be stored (db down)"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parseEvalTag (eval_runner._experiment_tag format)", () => {
  it("extracts the arm label, with stage, with ':' inside the label, with config arm", () => {
    expect(parseEvalTag("eval:set1:task-a:qwen-lmstudio:1")).toBe("qwen-lmstudio");
    expect(parseEvalTag("eval:set1:task-a:qwen-lmstudio+bare-claude:2:plan")).toBe("qwen-lmstudio+bare-claude");
    expect(parseEvalTag("eval:set1:task-a:qwen-ollama:qwen3-coder:30b-a3b:3")).toBe("qwen-ollama:qwen3-coder:30b-a3b");
    expect(parseEvalTag("eval:set1:task-a:claude:1:impl")).toBe("claude");
  });

  it("rejects non-eval tags and malformed eval tags", () => {
    expect(parseEvalTag("auto-baseline-main-x-1700000000")).toBeNull();
    expect(parseEvalTag("eval:set1:task-a")).toBeNull();
    expect(parseEvalTag("eval:set1:task-a:label-without-rep")).toBeNull();
    expect(parseEvalTag("")).toBeNull();
  });
});

describe("ATTACK-5: fast mode is priced from published fast rates", () => {
  it("opus-5-5 fast 1M in + 1M out = $48 list-price; standard turn $24; unpublished fast model is na", () => {
    const tl = build(["fast-priced.jsonl"]);
    const usd = (i: number): number => {
      const c = tl.turns[i]!.cost;
      if (c.kind !== "usd") throw new Error(`turn ${i} is ${c.kind}`);
      return c.usd;
    };
    expect(usd(0)).toBeCloseTo(48, 9);
    expect(tl.turns[0]!.cost).toMatchObject({ label: "list_price_estimate_not_billed" });
    expect(usd(1)).toBeCloseTo(24, 9);
    expect(tl.turns[4]!.cost).toEqual({ kind: "na", reason: "fast_rate_unpublished" });
    expect(tl.totalPartial).toBe(true);
  });
});

describe("ATTACK-1: malformed lines are never silent", () => {
  it("a truncated assistant line is a possible missing turn, flagged, and makes the total partial", () => {
    const tl = build(["truncated-assistant.jsonl"]);
    expect(tl.turns.map((t) => t.messageId)).toEqual(["msg_T01", "msg_T03"]);
    expect(tl.quality.audit.unrecognizedLines).toBe(2); // truncated line + garbage line
    expect(tl.quality.audit.missingTurns).toBe(1); // only the assistant-looking one
    expect(tl.totalPartial).toBe(true);
  });

  it("garbage that does not look like an assistant line is counted but is not a missing turn", () => {
    const tl = build(["malformed.jsonl"]);
    expect(tl.quality.audit.unrecognizedLines).toBe(5);
  });
});

describe("ATTACK-3: API error lines are counted and surfaced", () => {
  it("synthetic and isApiErrorMessage lines are counted once each and never become turns", () => {
    const tl = build(["api-error.jsonl"]);
    expect(tl.turns.map((t) => t.messageId)).toEqual(["msg_E01", "msg_E02"]);
    expect(tl.quality.audit.apiErrorLines).toBe(2);
  });
});

describe("ATTACK-4/7: cache usage anomalies are na, flagged, never 0", () => {
  const tl = build(["cache-anomalies.jsonl"]);

  it("inconsistent split, both directions", () => {
    expect(tl.turns[0]!.costSplit.cacheWrite).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(tl.turns[0]!.cost).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(tl.turns[1]!.costSplit.cacheWrite).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
  });

  it("a missing cache field keeps the turn with the tokens it reported", () => {
    expect(tl.turns).toHaveLength(6);
    expect(tl.turns[2]!.tokens.input).toBe(10);
    expect(tl.turns[2]!.costSplit.cacheWrite).toEqual({ kind: "na", reason: "cache_creation_missing" });
    expect(tl.turns[2]!.cost).toEqual({ kind: "na", reason: "cache_creation_missing" });
    expect(tl.turns[3]!.costSplit.cacheRead).toEqual({ kind: "na", reason: "cache_read_missing" });
  });

  it("A1: a missing cache field is null in tokens and cacheHitPct, never 0; a reported 0 stays 0", () => {
    expect(tl.turns[2]!.tokens.cacheCreation).toBeNull(); // msg_C03: cache_creation_input_tokens absent
    expect(tl.turns[2]!.tokens.cacheRead).toBe(0); // reported
    expect(tl.turns[2]!.cacheHitPct).toBeNull();
    expect(tl.turns[3]!.tokens.cacheRead).toBeNull(); // msg_C04: cache_read_input_tokens absent
    expect(tl.turns[3]!.tokens.cacheCreation).toBe(0);
    expect(tl.turns[3]!.cacheHitPct).toBeNull();
    expect(tl.turns[4]!.cacheHitPct).toBe(33.3); // complete: 20 / (10 + 20 + 30) is 33.3%
  });

  it("the audit counts the four anomalous turns and the total is partial", () => {
    expect(tl.quality.audit.cacheAnomalies).toBe(4);
    expect(tl.totalPartial).toBe(true);
    expect(tl.quality.audit.missingTurns).toBe(0); // not dropped
  });
});

describe("ATTACK-6: chain breaks use the uuid set of ALL files", () => {
  it("a subagent line parented on the main file is not a break", () => {
    expect(build(["chain-main.jsonl", "chain-sub.jsonl"]).quality.audit.missingTurns).toBe(0);
  });

  it("but the sub file alone has a genuine break", () => {
    expect(build(["chain-sub.jsonl"]).quality.audit.missingTurns).toBe(1);
  });
});

describe("ATTACK-11: routing line must be the trace at the end of the last text block", () => {
  const tl = build(["routing-quoted.jsonl"]);
  const line = "\u{1F500} Routing: backend change \u2192 python-backend agent (Sonnet, 10x)".replace(/\\u\{1F500\}/, "\u{1F500}");
  const t = (i: number) => tl.turns[i]!.routing.traceLine;

  it("a quoted example followed by prose is not a trace", () => {
    expect(t(0)).toBeNull();
    expect(t(3)).toBeNull(); // trace first, prose after
  });

  it("a trace ending the response (optionally + one indented Why: line, trailing blanks) is taken", () => {
    expect(t(1)).toContain("Routing: backend change");
    expect(t(2)).toContain("Routing: backend change");
    expect(t(5)).toContain("Routing: backend change");
    expect(t(1)!.startsWith("\u{1F500} Routing:")).toBe(true);
    expect(line.length).toBeGreaterThan(0);
  });

  it("only the LAST text block counts", () => {
    expect(t(4)).toBeNull();
  });
});

describe("ATTACK-12: disagreeing duplicate usage is flagged (last line still wins)", () => {
  it("counts the id whose lines disagree, not the one whose lines agree", () => {
    const tl = build(["usage-disagree.jsonl"]);
    expect(tl.turns[0]!.tokens.output).toBe(2);
    expect(tl.quality.audit.usageDisagreements).toBe(1);
  });
});

describe("REVIEW-3: proxy-log evidence", () => {
  const sid = "00000000-0000-4000-8000-000000000002";
  const setup = (): { root: string } => {
    const root = mkdtempSync(join(tmpdir(), "rx-proxylog-"));
    mkdirSync(join(root, "-p"), { recursive: true });
    writeFileSync(join(root, "-p", `${sid}.jsonl`), readFileSync(join(fixDir, "old-no-split.jsonl")));
    return { root };
  };

  it("a configured but missing proxy log is no evidence: no_proxy_log, mode plain", async () => {
    const { root } = setup();
    try {
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, now: NOW, proxyLogPath: join(root, "nope.log") });
      expect(tl.turns.every((t) => t.routing.reason === "no_proxy_log")).toBe(true);
      expect(tl.mode).toBe("plain");
      expect(tl.attribution.noProxyLog).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a directory or unreadable path is also no evidence", async () => {
    const { root } = setup();
    try {
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, now: NOW, proxyLogPath: root });
      expect(tl.turns[0]!.routing.reason).toBe("no_proxy_log");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a readable proxy log gives unattributed + proxy_lane_unknown until B5", async () => {
    const { root } = setup();
    try {
      const log = join(root, "proxy.log");
      writeFileSync(log, "");
      const tl = await buildRunTimeline(null, sid, { projectsDir: root, now: NOW, proxyLogPath: log });
      expect(tl.turns.every((t) => t.routing.reason === "unattributed")).toBe(true);
      expect(tl.mode).toBe("proxy_lane_unknown");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ATTACK-2 / ATTACK-8 / ATTACK-9: transcript discovery", () => {
  it("an unreadable transcript throws TranscriptReadError naming the file (never 'no turns')", async () => {
    const root = mkdtempSync(join(tmpdir(), "rx-unreadable-"));
    try {
      const sid = "sess-dir";
      mkdirSync(join(root, "-p", `${sid}.jsonl`), { recursive: true }); // a directory where the file should be
      await expect(buildRunTimeline(null, sid, { projectsDir: root })).rejects.toMatchObject({
        name: "TranscriptReadError",
        code: "EISDIR",
      });
      await expect(buildRunTimeline(null, sid, { projectsDir: root })).rejects.toThrow(/sess-dir\.jsonl/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("latest skips ids that cannot be looked up and picks the newest valid session", async () => {
    const root = mkdtempSync(join(tmpdir(), "rx-latest-"));
    try {
      mkdirSync(join(root, "-p"), { recursive: true });
      const valid = join(root, "-p", "good-session.jsonl");
      const dotted = join(root, "-p", "my.dotted.id.jsonl");
      writeFileSync(valid, "");
      writeFileSync(dotted, "");
      utimesSync(valid, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      expect(await findLatestSessionId(root)).toBe("good-session");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sessionExists: transcript present (even empty) yes; unknown or invalid id no", async () => {
    const root = mkdtempSync(join(tmpdir(), "rx-exists-"));
    try {
      mkdirSync(join(root, "-p"), { recursive: true });
      writeFileSync(join(root, "-p", "empty-one.jsonl"), "");
      expect(await sessionExists(null, "empty-one", root)).toBe(true);
      expect(await sessionExists(null, "nope", root)).toBe(false);
      expect(await sessionExists(null, "../../x", root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// #296: the dashboard read transcripts from os.homedir()/.claude/projects (= /root in
// the container) while the watcher read CLAUDE_PROJECTS_DIR, so every session said
// "transcript no longer on disk". Both now resolve through watcherProjectsDir().
describe("watcherProjectsDir", () => {
  it("is CLAUDE_PROJECTS_DIR when set", () => {
    expect(watcherProjectsDir({ CLAUDE_PROJECTS_DIR: "/mnt/projects" })).toBe("/mnt/projects");
  });
  it("defaults to the container mount, never the home directory", () => {
    expect(watcherProjectsDir({})).toBe("/host-claude-projects");
    expect(watcherProjectsDir({ CLAUDE_PROJECTS_DIR: "  " })).toBe("/host-claude-projects");
  });
});

describe("timelineProjectsDir (dashboard read path)", () => {
  it("follows CLAUDE_PROJECTS_DIR when set", () => {
    expect(timelineProjectsDir({ CLAUDE_PROJECTS_DIR: "/mnt/p" }, () => false)).toBe("/mnt/p");
  });
  it("uses the container mount when it exists", () => {
    expect(timelineProjectsDir({}, (p) => p === "/host-claude-projects")).toBe("/host-claude-projects");
  });
  it("falls back to ~/.claude/projects on a host run (pnpm dev) without the mount", () => {
    expect(timelineProjectsDir({}, () => false)).toBe(defaultProjectsDir());
  });
});
