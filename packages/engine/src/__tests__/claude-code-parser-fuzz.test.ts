/**
 * Fuzz harness for claude-code-parser.ts — parseClaudeCodeSession
 *
 * Generates 100 random session-jsonl payloads using a seeded PRNG and
 * asserts the parser never throws and returns either a valid SessionSnapshot
 * (with a non-empty sessionId) or null.
 *
 * CI tag: included in standard vitest run (no special flag needed).
 *
 * Phase 5 test infrastructure — parser fuzz (Task #1 in Phase 5 test list).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeProjectPath,
  parseClaudeCodeLogs,
  parseClaudeCodeSession,
  parseProjectTranscripts,
} from "../parsers/claude-code-parser.js";
import { getScanner } from "../scanners/index.js";
import { ClaudeCodeAdapter } from "../adapters/claude-code.js";

// ─── Seeded PRNG (LCG — deterministic across runs) ───────────────────────────

function makePrng(seed: number) {
  let s = seed >>> 0;
  return function rand(): number {
    // LCG parameters from Numerical Recipes
    s = Math.imul(1664525, s) + 1013904223;
    return (s >>> 0) / 4294967296;
  };
}

// ─── Random string generation helpers ────────────────────────────────────────

function randomString(rand: () => number, maxLen: number): string {
  const len = Math.floor(rand() * maxLen);
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGH0123456789\u0000\u{103FF}\u00FF\u2603"; // NUL + astral/Latin-1/BMP chars, escaped so the file stays text
  let s = "";
  for (let i = 0; i < len; i++) {
    s += chars[Math.floor(rand() * chars.length)];
  }
  return s;
}

function randomJson(rand: () => number): unknown {
  const choice = rand();
  if (choice < 0.1) return null;
  if (choice < 0.2) return rand();
  if (choice < 0.3) return randomString(rand, 50);
  if (choice < 0.4) return { type: randomString(rand, 10) };
  if (choice < 0.5) return [randomString(rand, 10), randomJson(rand)];
  // Valid-ish JSONL message shapes
  return {
    type: choice < 0.6 ? "assistant" : choice < 0.7 ? "system" : "user",
    sessionId: rand() > 0.3 ? `sess_${randomString(rand, 20)}` : undefined,
    timestamp: rand() > 0.4 ? new Date(Date.now() - Math.floor(rand() * 1e9)).toISOString() : undefined,
    cwd: rand() > 0.5 ? `/tmp/${randomString(rand, 15)}` : undefined,
    message: rand() > 0.4 ? {
      model: rand() > 0.5 ? "claude-3-haiku-20240307" : randomString(rand, 30),
      usage: rand() > 0.3 ? {
        input_tokens: Math.floor(rand() * 10000),
        output_tokens: Math.floor(rand() * 5000),
        cache_creation_input_tokens: Math.floor(rand() * 1000),
        cache_read_input_tokens: Math.floor(rand() * 500),
      } : undefined,
      content: rand() > 0.4 ? [
        {
          type: "tool_use",
          name: rand() > 0.5 ? "Write" : randomString(rand, 20),
          input: { file_path: `/src/${randomString(rand, 10)}.ts` },
        },
      ] : randomString(rand, 30),
    } : undefined,
  };
}

function generatePayload(rand: () => number, lineCount: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    const choice = rand();
    if (choice < 0.05) {
      // Completely malformed JSON
      lines.push(randomString(rand, 200));
    } else if (choice < 0.08) {
      // Empty line
      lines.push("");
    } else if (choice < 0.1) {
      // Oversized line (should be skipped by parser)
      lines.push("x".repeat(250_000));
    } else if (choice < 0.12) {
      // NUL bytes embedded
      lines.push('{"type":"system","sessionId":"s_\x00\x00"}');
    } else if (choice < 0.15) {
      // Unicode edge cases
      lines.push('{"type":"assistant","sessionId":"\u0000\u{1F600}"}'); // NUL + emoji, escaped so the file stays text
    } else {
      try {
        lines.push(JSON.stringify(randomJson(rand)));
      } catch {
        lines.push("{}");
      }
    }
  }
  return lines;
}

// ─── Fuzz tests ───────────────────────────────────────────────────────────────

describe("parseClaudeCodeSession fuzz (100 random payloads)", () => {
  const SEED = 42;
  const NUM_RUNS = 100;
  const rand = makePrng(SEED);

  for (let i = 0; i < NUM_RUNS; i++) {
    const lineCount = Math.floor(rand() * 50) + 1;
    const lines = generatePayload(rand, lineCount);

    it(`fuzz run ${i + 1} (${lineCount} lines, seed ${SEED})`, () => {
      let result: ReturnType<typeof parseClaudeCodeSession> | undefined;
      let threw = false;

      try {
        result = parseClaudeCodeSession(lines);
      } catch {
        threw = true;
      }

      // Contract: NEVER throws
      expect(threw, `parseClaudeCodeSession threw on fuzz run ${i + 1}`).toBe(false);

      // Contract: returns either valid object or null
      if (result !== null && result !== undefined) {
        expect(typeof result.sessionId).toBe("string");
        expect(result.sessionId.length).toBeGreaterThan(0);
        // null = no request could be priced (unregistered model); otherwise a finite, non-negative USD.
        if (result.costUsd !== null) {
          expect(typeof result.costUsd).toBe("number");
          expect(Number.isFinite(result.costUsd)).toBe(true);
          expect(result.costUsd).toBeGreaterThanOrEqual(0);
        }
        expect(result.inputTokens).toBeGreaterThanOrEqual(0);
        expect(result.outputTokens).toBeGreaterThanOrEqual(0);
      }
    });
  }
});

// ─── Cost by EXACT model id (no Sonnet fallback) — parser, live scanner, adapter ──

describe("Claude Code cost paths price by exact model id (rate card), never a Sonnet guess", () => {
  const M = 1_000_000;
  const turn = (model: string, i: number, usage: Record<string, number> = { input_tokens: M, output_tokens: M, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) =>
    JSON.stringify({
      type: "assistant", sessionId: "s-price", cwd: "/tmp/proj", uuid: `u${i}`, timestamp: `2026-11-29T10:00:0${i}.000Z`,
      message: { role: "assistant", model, usage, content: [{ type: "text", text: "x" }] },
    });
  const userLine = (pad: number) =>
    JSON.stringify({ type: "user", sessionId: "s-price", cwd: "/tmp/proj", timestamp: "2026-11-29T09:59:59.000Z",
      message: { role: "user", content: "p".repeat(pad) } });

  it("parseClaudeCodeSession sums per request: opus-4-8 $30 + sonnet-5-5 $12 (was 2 x Sonnet = $36)", () => {
    const r = parseClaudeCodeSession([userLine(10), turn("claude-opus-4-8", 1), turn("claude-sonnet-5-5", 2)]);
    expect(r!.costUsd).toBeCloseTo(42, 9);
  });

  it("parseClaudeCodeSession: unpriced requests add nothing; all-unpriced is null", () => {
    expect(parseClaudeCodeSession([turn("gpt-4o", 1), turn("claude-opus-5-5", 2)])!.costUsd).toBeCloseTo(24, 9);
    expect(parseClaudeCodeSession([turn("gpt-4o", 1)])!.costUsd).toBeNull();
    expect(parseClaudeCodeSession([turn("qwen3.8-27b", 1)])!.costUsd).toBe(0); // registered local = $0
  });

  describe("files under a temporary HOME", () => {
    let home: string;
    let savedHome: string | undefined;
    const project = "/tmp/arth-pricing-proj";
    beforeAll(() => {
      savedHome = process.env.HOME;
      home = mkdtempSync(join(tmpdir(), "arth-pricing-home-"));
      process.env.HOME = home;
      const projDir = join(home, ".claude", "projects", encodeProjectPath(project));
      mkdirSync(projDir, { recursive: true });
      const f = join(projDir, "s-price.jsonl");
      // >= 5KB so the live scanner does not skip it as a ghost session.
      writeFileSync(f, [userLine(6000), turn("claude-opus-4-8", 1), turn("gpt-4o", 2)].join("\n") + "\n");
      const old = new Date(Date.now() - 30 * 60 * 1000); // outside the scanner's fuser window
      utimesSync(f, old, old);
      const metaDir = join(home, ".claude", "usage-data", "session-meta");
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, "s-meta.json"), JSON.stringify({
        session_id: "s-meta", project_path: project, start_time: "2026-11-29T10:00:00.000Z", duration_minutes: 5,
        input_tokens: M, output_tokens: M, tool_counts: {}, languages: {}, git_commits: 0, tool_errors: 0,
        lines_added: 0, lines_removed: 0, files_modified: 0,
      }));
    });
    afterAll(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    });

    it("parseProjectTranscripts prices opus-4-8 at $5/$25 and adds nothing for the unpriced gpt-4o turn", async () => {
      const sessions = await parseProjectTranscripts(project);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.costUsd).toBeCloseTo(30, 9); // was (2M in + 2M out) x Opus-3 tier = $180
    });

    it("live scanner prices per request by exact id", async () => {
      const scanner = getScanner("claude-code")!;
      const snaps = await scanner.scan(project, { cutoffMs: 0, activeThresholdMs: 1, maxFiles: 10 });
      expect(snaps).toHaveLength(1);
      expect(snaps[0]!.costUsd).toBeCloseTo(30, 9);
    });

    it("session-meta has no model id: cost is unpriced (null), not a Sonnet estimate", async () => {
      const r = await parseClaudeCodeLogs(join(home, ".claude"));
      const s = r.sessions.find((x) => x.sessionId === "s-meta");
      expect(s).toBeDefined();
      expect(s!.costUsd).toBeNull();
    });
  });

  it("ClaudeCodeAdapter.estimateCost: exact id priced, tier word / missing model unpriced", () => {
    const a = new ClaudeCodeAdapter();
    const ev = (data: Record<string, unknown>) => ({ id: "e", sessionId: "s", type: "agent_spawned", data, timestamp: new Date() }) as Parameters<typeof a.estimateCost>[0];
    expect(a.estimateCost(ev({ model: "claude-opus-5-5", inputTokens: M, outputTokens: M })).estimatedUSD).toBeCloseTo(24, 9);
    expect(a.estimateCost(ev({ model: "sonnet", inputTokens: M, outputTokens: M })).estimatedUSD).toBeNull();
    expect(a.estimateCost(ev({ inputTokens: M, outputTokens: M })).estimatedUSD).toBeNull();
  });
});

