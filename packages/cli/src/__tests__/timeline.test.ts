import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, utimesSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { sql } from "drizzle-orm";
import { buildRunTimeline, createDb, closeDb, traces, ingestOtlpLogs } from "@arth/engine";
import {
  executeTimeline,
  renderTimeline,
  colorEnabled,
  fmtCostValue,
  fmtUsd,
  fitColumn,
  registerTimelineCommand,
} from "../commands/timeline.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "..", "..", "..", "engine", "src", "__tests__", "fixtures", "run-explorer");
const NOW = new Date("2026-11-29T00:00:00Z");
const SID_PLAIN = "00000000-0000-4000-8000-000000000001";
const SID_OLD = "00000000-0000-4000-8000-000000000002";
const SID_UNREG = "00000000-0000-4000-8000-000000000005";
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/;

let root: string;

function place(fixture: string, sessionId: string, mtime: Date): void {
  const proj = join(root, "-work-project");
  mkdirSync(proj, { recursive: true });
  const dest = join(proj, `${sessionId}.jsonl`);
  copyFileSync(join(fixDir, fixture), dest);
  utimesSync(dest, mtime, mtime);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rx-cli-timeline-"));
  const old = new Date(NOW.getTime() - 3_600_000);
  place("plain-multiline.jsonl", SID_PLAIN, new Date(NOW.getTime() - 1000)); // newest => latest + live
  place("old-no-split.jsonl", SID_OLD, old);
  place("unregistered-models.jsonl", SID_UNREG, new Date(old.getTime() - 1000));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const env = { projectsDir: undefined as string | undefined, now: NOW, color: false };
const run = (sid: string, opts: Parameters<typeof executeTimeline>[1] = {}) =>
  executeTimeline(sid, opts, { ...env, projectsDir: root });

describe("arth timeline --json", () => {
  it("prints the RunTimeline exactly (same object as buildRunTimeline)", async () => {
    const r = await run(SID_OLD, { json: true });
    expect(r.exitCode).toBe(0);
    const expected = await buildRunTimeline(null, SID_OLD, { projectsDir: root, now: NOW });
    expect(JSON.parse(r.stdout)).toEqual(JSON.parse(JSON.stringify(expected)));
  });

  it("snapshot of the contract fields for a known fixture turn", async () => {
    const tl = JSON.parse((await run(SID_OLD, { json: true })).stdout);
    expect(tl).toMatchObject({
      sessionId: SID_OLD,
      live: false,
      mode: "plain",
      evalArm: null,
      logsExporter: "off",
      firstRun: false,
      totalPartial: false,
      unregisteredModels: [],
      attribution: { matchedExact: 0, matchedWindow: 0, unattributed: 0, noProxyLog: 2, notes: [] },
    });
    const t = tl.turns[0];
    expect(t).toMatchObject({
      index: 1,
      messageId: "msg_B01",
      requestId: null,
      model: "claude-sonnet-4-6",
      isSidechain: false,
      provider: "anthropic",
      tokens: { input: 10, cacheRead: 20, cacheCreation: 300, cacheWrite5m: null, cacheWrite1h: null, output: 40 },
      cacheHitPct: 6.1,
      routing: { reason: "no_proxy_log", answered: "claude-sonnet-4-6", requested: null, flags: [], traceLine: null, match: null },
      latency: { kind: "na", reason: "logs_exporter_off" },
      error: null,
    });
    expect(t.cost.kind).toBe("usd");
    // 10*3 + 20*0.3 + 300*3.75 + 40*15 = 1761 per-million-token dollars
    expect(t.cost.usd).toBeCloseTo(1761 / 1e6, 12);
  });
});

describe("arth timeline text output", () => {
  it("shows header sentence, per-turn rows, rate card and attribution text", async () => {
    const r = await run(SID_PLAIN);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("list-price estimate, not billed");
    expect(r.stdout).toContain("3 models");
    expect(r.stdout).toContain("Live (in progress)");
    expect(r.stdout).toMatch(/Rate card: 20\d\d-\d\d-\d\d\.\d \(20\d\d-\d\d-\d\d\)/);
    expect(r.stdout).toContain("Routing: 3 of 3 turns unattributed");
    expect(r.stdout).toContain("OTEL logs exporter off");
    expect(r.stdout).toContain("claude-opus-4-7");
    expect(r.stdout).toContain("claude-haiku-4-5");
  });

  it("lists unregistered models and shows 'price unknown', never $0", async () => {
    const r = await run(SID_UNREG);
    expect(r.stdout).toContain("Unregistered models (price unknown): mystery-model-x");
    expect(r.stdout).toContain("price unknown");
    expect(r.stdout).toContain("partial");
    expect(r.stdout).not.toMatch(/\$0\.0000(?! list)/);
  });

  it("every dollar figure is labelled", async () => {
    const out = (await run(SID_PLAIN)).stdout;
    for (const line of out.split("\n")) {
      for (const m of line.matchAll(/\$\d+\.\d+(?<rest>[^$]*)/g)) {
        expect(m.groups!["rest"], line).toMatch(/^\s*(list-price est|estimate|local)/);
      }
    }
  });

  it("ATTACK-9: an unknown or invalid session id is 'not found' with a non-zero exit", async () => {
    const r = await run("no-such-session");
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("session no-such-session not found");
    const bad = await run("../../x");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("not found");
  });

  it("a session that exists but has no turns keeps the first-run hint (exit 0)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-emptysess-"));
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      writeFileSync(join(dir, "-p", "empty-session.jsonl"), "");
      const r = await executeTimeline("empty-session", {}, { ...env, projectsDir: dir });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain("No turns found for this session.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("'latest' resolves to the most recently modified transcript", async () => {
    const r = await run("latest");
    expect(r.stdout).toContain(`session ${SID_PLAIN}`);
  });

  it("'latest' with no transcripts is an error", async () => {
    const empty = mkdtempSync(join(tmpdir(), "rx-cli-empty-"));
    try {
      const r = await executeTimeline("latest", {}, { ...env, projectsDir: empty });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("No Claude Code transcripts");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("filters and --turn", () => {
  it("--model keeps only exact matches", async () => {
    const out = (await run(SID_PLAIN, { model: "claude-haiku-4-5" })).stdout;
    expect(out).toContain("showing 1 of 3 turns");
  });

  it("ATTACK-3: --errors without an error source says so (and counts API error lines) instead of 'no turns match'", async () => {
    const out = (await run(SID_PLAIN, { errors: true })).stdout;
    expect(out).toContain("error detail needs the OTEL logs exporter");
    expect(out).toContain("1 API error line(s) in transcript");
    expect(out).not.toContain("no turns match the filter");
  });

  it("--reason filters on routing reason and validates the value", async () => {
    expect((await run(SID_PLAIN, { reason: "no_proxy_log" })).stdout).toContain("showing 3 of 3 turns");
    expect((await run(SID_PLAIN, { reason: "repoint" })).stdout).toContain("showing 0 of 3 turns");
    const bad = await run(SID_PLAIN, { reason: "bogus" });
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toContain("Invalid --reason");
  });

  it("--sort latency accepts only 'latency'; all-na latency keeps turn order", async () => {
    const ok = await run(SID_PLAIN, { sort: "latency" });
    expect(ok.exitCode).toBe(0);
    expect((await run(SID_PLAIN, { sort: "cost" })).exitCode).toBe(2);
  });

  it("--turn N prints detail with verbatim trace line, split, and labelled cost", async () => {
    const r = await run(SID_PLAIN, { turn: 1 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("turn 1 of 3");
    expect(r.stdout).toContain("trace line (as written by the assistant): \u{1F500} Routing: backend change → python-backend agent (Sonnet, 10x)");
    expect(r.stdout).toContain("5m: 1,000   1h: 2,000");
    expect(r.stdout).toContain("list-price estimate, not a billed amount");
  });

  it("--turn on a turn without a trace line and without a split says so", async () => {
    const r = await run(SID_OLD, { turn: 2 });
    expect(r.stdout).toContain("no trace line for this turn");
    expect(r.stdout).toContain("5m/1h split: not recorded");
    expect(r.stdout).toContain("Request id:   not recorded");
  });

  it("--turn out of range and invalid are errors", async () => {
    const r = await run(SID_PLAIN, { turn: 99 });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("Turn 99 not found");
    expect((await run(SID_PLAIN, { turn: 0 })).exitCode).toBe(2);
    expect((await run(SID_PLAIN, { turn: Number.NaN })).exitCode).toBe(2);
  });
});

describe("NO_COLOR", () => {
  it("colorEnabled honours NO_COLOR and TTY", () => {
    expect(colorEnabled({ NO_COLOR: "1" }, true)).toBe(false);
    expect(colorEnabled({}, false)).toBe(false);
    expect(colorEnabled({}, true)).toBe(true);
    expect(colorEnabled({ NO_COLOR: "" }, true)).toBe(true);
  });

  it("no ANSI escapes when color is off; escapes present when on", async () => {
    expect((await run(SID_PLAIN)).stdout).not.toMatch(ANSI);
    expect((await run(SID_PLAIN, { turn: 1 })).stdout).not.toMatch(ANSI);
    const on = await executeTimeline(SID_PLAIN, {}, { ...env, projectsDir: root, color: true });
    expect(on.stdout).toMatch(ANSI);
  });
});

describe("registered command (end to end through Commander)", () => {
  it("writes to stdout and honours NO_COLOR from the environment", async () => {
    const program = new Command();
    registerTimelineCommand(program);
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const prevHome = process.env["HOME"];
    const prevNc = process.env["NO_COLOR"];
    // HOME points at a scratch dir containing .claude/projects -> the default dir is used.
    const home = mkdtempSync(join(tmpdir(), "rx-cli-home-"));
    try {
      mkdirSync(join(home, ".claude", "projects", "-work-project"), { recursive: true });
      copyFileSync(
        join(fixDir, "old-no-split.jsonl"),
        join(home, ".claude", "projects", "-work-project", `${SID_OLD}.jsonl`),
      );
      process.env["HOME"] = home;
      process.env["NO_COLOR"] = "1";
      await program.parseAsync(["node", "arth", "timeline", SID_OLD]);
    } finally {
      spy.mockRestore();
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      if (prevNc === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = prevNc;
      rmSync(home, { recursive: true, force: true });
    }
    const out = writes.join("");
    expect(out).toContain(`session ${SID_OLD}`);
    expect(out).not.toMatch(ANSI);
  });
});

describe("fmtCostValue", () => {
  it("never renders missing data as 0", () => {
    expect(fmtCostValue({ kind: "unknown", reason: "unregistered_model" })).toBe("price unknown");
    expect(fmtCostValue({ kind: "na", reason: "cache_write_rate_unpublished" })).toContain("n/a");
    expect(fmtCostValue({ kind: "local0" })).toBe("$0.00 local");
    expect(fmtCostValue({ kind: "usd", usd: 0.5, label: "estimate" })).toBe("$0.5000 estimate");
  });
});

describe("QA fixes: model column truncation and sub-cent rendering", () => {
  it("fitColumn truncates with an ellipsis and leaves short ids alone", () => {
    expect(fitColumn("claude-opus-4-7", 34)).toBe("claude-opus-4-7");
    const out = fitColumn("accounts/fireworks/models/deepseek-v4-pro-0813-extra-long", 34);
    expect(out.length).toBe(33);
    expect(out.endsWith("…")).toBe(true);
  });

  it("long model ids never run into the routing column; --json keeps the full id", async () => {
    const long = "accounts/fireworks/models/an-extremely-long-model-identifier-v1";
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-long-"));
    try {
      const proj = join(dir, "-p");
      mkdirSync(proj, { recursive: true });
      const text = readFileSync(join(fixDir, "old-no-split.jsonl"), "utf8").split("claude-sonnet-4-6").join(long);
      writeFileSync(join(proj, "long-sess.jsonl"), text);
      const r = await executeTimeline("long-sess", {}, { ...env, projectsDir: dir });
      const row = r.stdout.split("\n").find((l) => l.startsWith("1 "))!;
      // columns: "#" (4) + time (10) + model (34) + routing
      expect(row.slice(14, 48)).toBe(fitColumn(long, 34).padEnd(34));
      expect(row.slice(48).startsWith("no_proxy_log")).toBe(true);
      const j = JSON.parse((await executeTimeline("long-sess", { json: true }, { ...env, projectsDir: dir })).stdout);
      expect(j.turns[0].model).toBe(long);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fmtUsd: positive sub-0.0001 amounts are '<$0.0001', never '$0.0000'", () => {
    expect(fmtUsd(0.00001)).toBe("<$0.0001");
    expect(fmtUsd(0.0001)).toBe("$0.0001");
    expect(fmtUsd(0)).toBe("$0.0000");
    expect(fmtCostValue({ kind: "usd", usd: 0.00002, label: "estimate" })).toBe("<$0.0001 estimate");
  });

  it("turn rows, model summary and header all use it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-tiny-"));
    try {
      const proj = join(dir, "-p");
      mkdirSync(proj, { recursive: true });
      // 1 input token on haiku-4-5 = $0.000001
      const line = JSON.stringify({
        type: "assistant",
        uuid: "a",
        parentUuid: null,
        timestamp: "2026-11-01T10:00:00.000Z",
        isSidechain: false,
        message: {
          id: "msg_t",
          model: "claude-haiku-4-5",
          content: [],
          usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });
      writeFileSync(join(proj, "tiny.jsonl"), line + "\n");
      const out = (await executeTimeline("tiny", {}, { ...env, projectsDir: dir })).stdout;
      expect(out).not.toContain("$0.0000");
      expect(out.match(/<\$0\.0001/g)!.length).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SC-15 decision: no eval label from JSONL", () => {
  it("footer says the label is not linked; evalArm null; gaps shape unchanged", async () => {
    const r = await run(SID_PLAIN);
    expect(r.stdout).toContain("eval label: not linked (needs DB)");
    const tl = JSON.parse((await run(SID_PLAIN, { json: true })).stdout);
    expect(tl.evalArm).toBeNull();
    expect(Object.keys(tl.gaps).sort()).toEqual(["decisions", "memory", "nexus", "phase", "quality", "router"]);
    expect(["plain", "direct"]).toContain(tl.mode);
  });
});

describe.skipIf(!process.env["DATABASE_URL"])("with a database (DATABASE_URL set)", () => {
  const U = `rxcli-${Date.now()}`;
  const url = process.env["DATABASE_URL"] ?? "";

  it("reads the eval label from the DB, flags the arm (SC-15) and ingests turn_facts on demand", async () => {
    const sid = `${U}-eval`;
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-db-"));
    const { db, client } = createDb(url);
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, "eval-arm-main-on-claude.jsonl"), join(dir, "-p", `${sid}.jsonl`));
      await db.insert(traces).values({
        traceId: `${sid}-t`,
        sessionId: sid,
        attributes: { "arth.experiment": "eval:setx:task1:qwen-lmstudio+bare-claude:1" },
      });
      const r = await executeTimeline(sid, {}, { projectsDir: dir, now: NOW, color: false, databaseUrl: url });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain("eval arm: qwen-lmstudio+bare-claude (spec qwen-lmstudio)");
      expect(r.stdout).toContain("main loop ran on Claude, not the arm's model");
      expect(r.stdout).not.toContain("eval label: not linked");
      const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from turn_facts where session_id = ${sid}`);
      expect(Array.from(rows)[0]!.n).toBe(3);
    } finally {
      await db.execute(sql`delete from turn_facts where session_id = ${sid}`);
      await db.execute(sql`delete from traces where session_id = ${sid}`);
      await closeDb(client);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a non-eval session with a DB says 'none recorded'; an unreachable DB falls back to JSONL", async () => {
    const sid = `${U}-plain`;
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-db2-"));
    const { db, client } = createDb(url);
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, "old-no-split.jsonl"), join(dir, "-p", `${sid}.jsonl`));
      const withDb = await executeTimeline(sid, {}, { projectsDir: dir, now: NOW, color: false, databaseUrl: url });
      expect(withDb.stdout).toContain("eval label: none recorded for this session");
      const down = await executeTimeline(
        sid,
        {},
        { projectsDir: dir, now: NOW, color: false, databaseUrl: "postgres://x:x@127.0.0.1:1/none" },
      );
      expect(down.exitCode).toBe(0);
      expect(down.stdout).toContain("eval label: not linked (needs DB)");
      expect(down.stdout).toContain("claude-sonnet-4-6");
    } finally {
      await db.execute(sql`delete from turn_facts where session_id = ${sid}`);
      await closeDb(client);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("red-team regressions (CLI)", () => {
  const withFixture = async (fixture: string, sid: string, fn: (dir: string) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-rt-"));
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, fixture), join(dir, "-p", `${sid}.jsonl`));
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const go = (dir: string, sid: string, opts: Parameters<typeof executeTimeline>[1] = {}) =>
    executeTimeline(sid, opts, { ...env, projectsDir: dir });

  it("ATTACK-1: unrecognized lines are shown and the audit never says 'no issues found'", async () => {
    await withFixture("truncated-assistant.jsonl", "trunc", async (dir) => {
      const out = (await go(dir, "trunc")).stdout;
      expect(out).toContain("unrecognized lines: 2");
      expect(out).toContain("1 missing turn(s)");
      expect(out).not.toContain("no issues found");
      expect(out).toContain("partial");
    });
  });

  it("ATTACK-2: an unreadable transcript is an error naming the file, never 'No turns found'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-eisdir-"));
    try {
      mkdirSync(join(dir, "-p", "dirsess.jsonl"), { recursive: true });
      const r = await go(dir, "dirsess");
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("dirsess.jsonl");
      expect(r.stderr).toContain("EISDIR");
      expect(r.stdout).not.toContain("No turns found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ATTACK-3: no error source => status is '\u2014' (not checked), never 'ok'; API error lines in the footer", async () => {
    await withFixture("api-error.jsonl", "apierr", async (dir) => {
      const out = (await go(dir, "apierr")).stdout;
      const rows = out.split("\n").filter((l) => l.includes("no_proxy_log"));
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.trimEnd().endsWith("\u2014")).toBe(true);
        expect(r).not.toMatch(/\bok$/);
      }
      expect(out).toContain("2 API error line(s) in transcript");
    });
  });

  it("ATTACK-4/7: cache anomalies are n/a in the table and flagged in the audit", async () => {
    await withFixture("cache-anomalies.jsonl", "cacheanom", async (dir) => {
      const out = (await go(dir, "cacheanom")).stdout;
      expect(out).toContain("n/a (inconsistent_cache_split)");
      expect(out).toContain("n/a (cache_creation_missing)");
      expect(out).toContain("4 turn(s) with missing/inconsistent cache usage fields");
    });
  });

  it("ATTACK-10: control characters / ESC in transcript strings never reach the terminal in text output; --json keeps them", async () => {
    await withFixture("unregistered-escape-model.jsonl", "esc", async (dir) => {
      for (const opts of [{}, { turn: 1 }]) {
        const out = (await go(dir, "esc", opts)).stdout;
        expect(out).not.toMatch(ANSI);
        // eslint-disable-next-line no-control-regex
        expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      }
      expect((await go(dir, "esc")).stdout).toContain("claude-opus-5-5[2J[31mFAKE");
      const j = JSON.parse((await go(dir, "esc", { json: true })).stdout);
      expect(j.turns[0].model).toBe("claude-opus-5-5\u001b[2J\u001b[31mFAKE");
    });
  });

  it("A1: a missing cache field renders as 'not recorded' (tokens) and n/a (hit rate), never 0", async () => {
    await withFixture("cache-anomalies.jsonl", "cacheanom2", async (dir) => {
      const d3 = (await go(dir, "cacheanom2", { turn: 3 })).stdout; // msg_C03: cache_creation absent
      expect(d3).toContain("cache creation: not recorded");
      expect(d3).toContain("cache read:     0");
      expect(d3).toContain("cache hit:      n/a");
      const d4 = (await go(dir, "cacheanom2", { turn: 4 })).stdout; // msg_C04: cache_read absent
      expect(d4).toContain("cache read:     not recorded");
    });
  });

  it("A6/A7: proxy-log truncation and stored-facts notices are printed as Note: lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-notes-"));
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, "old-no-split.jsonl"), join(dir, "-p", "notes-sess.jsonl"));
      const tl = await buildRunTimeline(null, "notes-sess", { projectsDir: dir, now: NOW });
      tl.attribution.notes.push("proxy log truncated to last 64 MB");
      tl.notices.push("transcript no longer on disk; showing stored facts");
      const out = renderTimeline(tl, {}, false);
      expect(out).toContain("Note: proxy log truncated to last 64 MB");
      expect(out).toContain("Note: transcript no longer on disk; showing stored facts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ATTACK-13: --turn takes digits only", async () => {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
    registerTimelineCommand(program);
    for (const bad of ["1abc", "-1", "1.5", ""]) {
      await expect(program.parseAsync(["node", "arth", "timeline", "x", "--turn", bad])).rejects.toThrow();
    }
  });

  it("REVIEW-3: non-Claude ids with no evidence render mode 'unknown'", async () => {
    await withFixture("direct-local.jsonl", "dl", async (dir) => {
      const out = (await go(dir, "dl")).stdout;
      expect(out).toMatch(/ · unknown/);
      expect(out).not.toMatch(/ · direct/);
      expect(out).toContain("no_proxy_log");
    });
  });
});

describe("proxy log join in the CLI (B5)", () => {
  const S = "00000000-0000-4000-8000-000000000020";
  const dir = mkdtempSync(join(tmpdir(), "rx-cli-proxy-"));
  const logPath = join(dir, "proxy.log");
  beforeAll(() => {
    mkdirSync(join(dir, "-p"), { recursive: true });
    copyFileSync(join(fixDir, "proxy-k1.jsonl"), join(dir, "-p", `${S}.jsonl`));
    copyFileSync(join(fixDir, "proxy-k1.log"), logPath);
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const go = (opts: Parameters<typeof executeTimeline>[1] = {}) =>
    executeTimeline(S, opts, { projectsDir: dir, proxyLogPath: logPath, inDocker: false, now: NOW, color: false });

  it("shows routing reasons and the attribution text; --reason filters on them", async () => {
    const out = (await go()).stdout;
    for (const r of ["proxy_plain", "repoint", "fallback", "unattributed"]) expect(out).toContain(r);
    expect(out).toContain("Routing: 1 of 7 turns unattributed (exact 5 \u00b7 window 1 \u00b7 unattributed 1 \u00b7 no proxy log 0)");
    const rep = (await go({ reason: "repoint" })).stdout;
    expect(rep).toContain("showing 1 of 7 turns");
  });

  it("--turn on the repointed turn shows requested, flags and the true answerer", async () => {
    const out = (await go({ turn: 3 })).stdout;
    expect(out).toContain("reason:     repoint");
    expect(out).toContain("requested:  kimi-k2-fireworks/accounts/fireworks/models/kimi-k2p7-code");
    expect(out).toContain("guard=main_loop_repoint:claude-sonnet-4-6");
    expect(out).toContain("Answered by:  claude-sonnet-4-6");
  });

  it("a mislabelled turn carries the mismatch flag", async () => {
    expect((await go({ turn: 7 })).stdout).toContain("answered_mismatch:accounts/fireworks/models/kimi-k2p7-code");
  });
});

describe("real post-K1 capture (T0 capture 3 re-run), end to end through `arth timeline` (SC-24)", () => {
  const SID = "6acd5ed9-745b-4b0f-9dd7-8b527828720a";

  it("reads HOME and ARTH_PROXY_LOG like the real command and reports 3 matched_exact", async () => {
    const home = mkdtempSync(join(tmpdir(), "rx-cli-k1-"));
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const saved = { HOME: process.env["HOME"], LOG: process.env["ARTH_PROXY_LOG"], NC: process.env["NO_COLOR"], DB: process.env["DATABASE_URL"] };
    try {
      mkdirSync(join(home, ".claude", "projects", "-work-project"), { recursive: true });
      copyFileSync(join(fixDir, "proxy-t0-3k1.jsonl"), join(home, ".claude", "projects", "-work-project", `${SID}.jsonl`));
      copyFileSync(join(fixDir, "proxy-t0-3k1.log"), join(home, "proxy.log"));
      process.env["HOME"] = home;
      process.env["ARTH_PROXY_LOG"] = join(home, "proxy.log");
      process.env["NO_COLOR"] = "1";
      delete process.env["DATABASE_URL"];
      const program = new Command();
      registerTimelineCommand(program);
      await program.parseAsync(["node", "arth", "timeline", SID, "--json"]);
      const tl = JSON.parse(writes.join(""));
      expect(tl.attribution).toEqual({ matchedExact: 3, matchedWindow: 0, unattributed: 0, noProxyLog: 0, notes: [] });
      expect(tl.turns.map((t: { routing: { match: string; reason: string } }) => [t.routing.match, t.routing.reason])).toEqual([
        ["exact", "proxy_plain"],
        ["exact", "proxy_plain"],
        ["exact", "proxy_plain"],
      ]);
      expect(tl.turns.every((t: { requestId: string }) => t.requestId.startsWith("req_arth_"))).toBe(true);
      expect(tl.mode).toBe("proxy_whole_session");
      // the text renderer says the same
      writes.length = 0;
      await program.parseAsync(["node", "arth", "timeline", SID]);
      const text = writes.join("");
      expect(text).toContain("Routing: 0 of 3 turns unattributed (exact 3 \u00b7 window 0 \u00b7 unattributed 0 \u00b7 no proxy log 0)");
      expect(text).not.toMatch(ANSI);
    } finally {
      spy.mockRestore();
      for (const [k, v] of [["HOME", saved.HOME], ["ARTH_PROXY_LOG", saved.LOG], ["NO_COLOR", saved.NC], ["DATABASE_URL", saved.DB]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!process.env["DATABASE_URL"])("OTEL logs in the CLI (B10, SC-8/SC-9)", () => {
  const url = process.env["DATABASE_URL"] ?? "";
  const K1 = "6acd5ed9-745b-4b0f-9dd7-8b527828720a";
  const JOIN_SID = "00000000-0000-4000-8000-0000000000aa";
  const read = (n: string): unknown => JSON.parse(readFileSync(join(fixDir, n), "utf8")) as unknown;

  async function withLogs(
    transcript: string,
    sid: string,
    logFiles: string[],
    fn: (dir: string) => Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-logs-"));
    const { db, client } = createDb(url);
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      copyFileSync(join(fixDir, transcript), join(dir, "-p", `${sid}.jsonl`));
      for (const f of logFiles) await ingestOtlpLogs(db, read(f));
      await fn(dir);
    } finally {
      await db.execute(sql`delete from turn_facts where session_id = ${sid}`);
      await db.execute(sql`delete from otel_log_events where session_id in (${K1}, ${JOIN_SID}) or session_id in (select session_id from otel_log_events where attributes->>'arth.experiment' like 'eval:rung0:%')`);
      await closeDb(client);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const go = (dir: string, sid: string, opts: Parameters<typeof executeTimeline>[1] = {}) =>
    executeTimeline(sid, opts, { projectsDir: dir, now: NOW, color: false, databaseUrl: url, inDocker: false });

  it("SC-8: real K1 capture logs give per-turn latency, TTFT (the ~102 s cold first token) and status ok", async () => {
    await withLogs("proxy-t0-3k1.jsonl", K1, ["otlp-logs-t0-3k1.json"], async (dir) => {
      const out = (await go(dir, K1)).stdout;
      expect(out).toContain("105188ms");
      expect(out).toContain("6608ms");
      expect(out).toContain("Latency: 3 of 3 turns joined to OTEL by request id; status ok = no error recorded.");
      const rows = out.split("\n").filter((l) => /^\d+\s/.test(l));
      expect(rows).toHaveLength(3);
      for (const r of rows) expect(r.trimEnd().endsWith("ok")).toBe(true);
      expect(out).not.toContain("logs exporter off");
      const detail = (await go(dir, K1, { turn: 1 })).stdout;
      expect(detail).toContain("latency: 105188ms (first token 102252ms)");
    });
  });

  it("SC-9: an api_error whose request id matches a turn is that turn's ERR status, with cause and next step", async () => {
    await withLogs("otel-join.jsonl", JOIN_SID, ["otlp-logs-t0.json"], async (dir) => {
      const out = (await go(dir, JOIN_SID)).stdout;
      expect(out).toContain("ERR http_429");
      expect(out).not.toContain("API errors without a transcript turn"); // this session's one error matched a turn
      const errs = (await go(dir, JOIN_SID, { errors: true })).stdout;
      expect(errs).toContain("showing 1 of 5 turns");
      expect(errs).toContain("ERR http_429");
      expect(errs).not.toContain("error detail needs the OTEL logs exporter");
      const detail = (await go(dir, JOIN_SID, { turn: 3 })).stdout;
      expect(detail).toContain("Error: http_429");
      expect(detail).toContain("next step: Rate limited or timed out");
    });
  });

  it("SC-9 (capture 2): every request failed, so there is no turn, yet the cause and next step are shown in one command", async () => {
    const p = read("otlp-logs-t0.json") as {
      resourceLogs: { scopeLogs: { logRecords: { attributes: { key: string; value: { stringValue?: string } }[] }[] }[] }[];
    };
    const cap2 = p.resourceLogs
      .flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords))
      .find((l) => l.attributes.some((a) => a.key === "event.name" && a.value.stringValue === "api_retries_exhausted"))!
      .attributes.find((a) => a.key === "session.id")!.value.stringValue!;
    const dir = mkdtempSync(join(tmpdir(), "rx-cli-cap2-"));
    const { db, client } = createDb(url);
    try {
      mkdirSync(join(dir, "-p"), { recursive: true });
      writeFileSync(join(dir, "-p", `${cap2}.jsonl`), ""); // CC wrote no assistant message
      await ingestOtlpLogs(db, p);
      for (const withTranscript of [true, false]) {
        if (!withTranscript) rmSync(join(dir, "-p", `${cap2}.jsonl`));
        const r = await executeTimeline(cap2, {}, { projectsDir: dir, now: NOW, color: false, databaseUrl: url, inDocker: false });
        expect(r.exitCode).toBe(0); // known through the DB even with no transcript file
        expect(r.stdout).toContain("No turns found for this session.");
        expect(r.stdout).toContain("API errors without a transcript turn: 2");
        expect(r.stdout).toContain("http_500");
        expect(r.stdout).toContain("System message must be at the beginning");
        expect(r.stdout).toMatch(/retries_exhausted .*\(attempts 10\)/);
        expect(r.stdout).toContain("next:  The endpoint failed internally");
        expect(r.stdout).toContain("next:  All retries failed");
      }
    } finally {
      await db.execute(sql`delete from otel_log_events where session_id = ${cap2}`);
      await closeDb(client);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without any logs the exporter is off: n/a, an enable hint, and --errors says error data is unavailable", async () => {
    await withLogs("proxy-t0-3k1.jsonl", K1, [], async (dir) => {
      const out = (await go(dir, K1)).stdout;
      expect(out).toContain("OTEL logs exporter off");
      expect(out).toContain("arth otel-setup");
      const errs = (await go(dir, K1, { errors: true })).stdout;
      expect(errs).toContain("error detail needs the OTEL logs exporter");
    });
  });
});

describe("SC-21 guard for cli timeline code", () => {
  it("has no MODEL_COSTS and no `?? 0`", () => {
    const src = readFileSync(join(here, "..", "commands", "timeline.ts"), "utf8");
    expect(src).not.toMatch(/MODEL_COSTS/);
    expect(src).not.toMatch(/\?\?\s*0\b/);
    expect(readdirSync(join(here, "..", "commands")).includes("timeline.ts")).toBe(true);
  });
});
