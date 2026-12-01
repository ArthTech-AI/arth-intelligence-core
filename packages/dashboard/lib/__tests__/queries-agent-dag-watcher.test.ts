/**
 * #296 — sessions synthesized by the engine's session-watcher (no toolkit hook,
 * Claude Code's default native telemetry) showed "Conversation only — no skill
 * or agent invoked" and a single DAG node, although /calibrate spawned 9 agents.
 *
 * Root cause: agent nodes were only built from a `Task` tool span (or the hook's
 * agent.start); Claude Code transcripts name the tool `Agent`. Skills were only
 * read from spans.skill_name, which the watcher never fills (its slash-command
 * prompt and `Skill` tool calls carry the name elsewhere).
 *
 * The fixtures are REAL transcript lines from an e2e run (trimmed, paths replaced
 * by /work/app), replayed through the engine's real watcher mapper + OTLP
 * normalizer, then fed to getSessionAgentDag through a mocked DB in the same row
 * shape its SQL projection returns. Ground truth (from the full transcripts):
 * calibrate spawned 9 agents of 7 types; /qa invoked the prime:revert-check skill.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mapJsonlToOtlp, normalizeOtlpBody, type JsonlEntry } from "@arth/engine";

vi.mock("server-only", () => ({}));
vi.mock("../session-title", () => ({ extractSessionTitle: vi.fn().mockResolvedValue("Test session") }));

// ─── Fixture replay ──────────────────────────────────────────────────────────

const FIX = resolve(__dirname, "fixtures/watcher-296");
const WATCHER = "claude-code-jsonl-synth";

function readEntries(file: string): JsonlEntry[] {
  return readFileSync(resolve(FIX, file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as JsonlEntry);
}

/** One watcher tick per transcript file, in the order given (subagent files often land first). */
function spanRows(sessionId: string, files: string[]) {
  let seq = 0;
  const rows: Record<string, unknown>[] = [];
  for (const f of files) {
    const out = mapJsonlToOtlp({ entries: readEntries(f), sessionId });
    for (const s of normalizeOtlpBody(out.body).spans) {
      const a = (s.attributes ?? {}) as Record<string, unknown>;
      const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : null);
      // Same projection as the SQL select in getSessionAgentDag.
      rows.push({
        spanId: s.spanId, traceId: s.traceId, seq: seq++, spanName: s.name,
        skillName: s.skillName ?? null, agentName: s.agentName ?? null,
        rawSkillName: str("skill.name"), rawAgentName: str("agent.name"),
        taskSubject: null, agentCostTier: null,
        toolName: str("tool.name"),
        inputSummary: str("tool.input_summary") ?? str("tool.input_preview"),
        outputSummary: str("tool.output_summary"),
        durationMs: s.durationMs ?? null, startNs: s.startNs ?? null, hasError: false,
        userPromptText: str("user.prompt_full") ?? str("user.prompt_teaser"),
        responseText: null,
        assistantText: str("assistant.message_teaser"),
      });
    }
  }
  return rows;
}

// ─── Mock DB (select chain in call order, then execute for native metrics) ────

let selectResponses: unknown[][] = [];
let selectIdx = 0;
function makeBuilder(result: unknown[]) {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "orderBy", "limit"]) b[m] = vi.fn().mockReturnValue(b);
  b.then = (resolveFn: (v: unknown) => void) => Promise.resolve(result).then(resolveFn);
  return b;
}
vi.mock("../db", () => ({
  getDb: () => ({
    select: () => makeBuilder(selectResponses[selectIdx++] ?? []),
    execute: async () => ({ rows: [] }), // no native cost metrics
  }),
}));

const { getSessionAgentDag } = await import("../queries-agent-dag");
const { composeSessionSummary } = await import("../session-summary");

function primeDb(sessionId: string, files: string[]) {
  const spans = spanRows(sessionId, files);
  const traceId = spans[0]!.traceId as string;
  selectIdx = 0;
  selectResponses = [
    [{ traceIdsCsv: traceId }],                                   // session_segments
    [{ traceId, tool: WATCHER, model: "claude-sonnet-5-5", outcome: "success", costUsd: null,
       costSource: null, inputTokens: null, outputTokens: null, cacheReadTokens: null,
       cacheWriteTokens: null, spanCount: spans.length, startedAt: new Date(), endedAt: new Date(),
       lastSpanAt: new Date() }],                                  // traces
    [],                                                            // turn_cost_facts
    spans,                                                         // spans
  ];
}

beforeEach(() => { selectIdx = 0; selectResponses = []; });

describe("getSessionAgentDag — session-watcher transcripts (#296)", () => {
  it("/calibrate: one skill node with the 9 `Agent`-tool sub-agents as children", async () => {
    const sid = "f572e768-c68f-4454-84a7-965c0e57cf92";
    // Subagent file first: the watcher's insert order is file order, not time order.
    primeDb(sid, ["calibrate-sub-scanner.jsonl", "calibrate-main.jsonl"]);
    const dag = await getSessionAgentDag(sid);

    const top = dag.nodes.filter((n) => n.parentNodeId === null);
    const skills = top.filter((n) => n.kind === "toolkit-skill" || n.kind === "claude-skill");
    expect(skills.map((n) => n.slug)).toEqual(["calibrate"]);

    const children = dag.nodes.filter((n) => n.parentNodeId === skills[0]!.id);
    expect(children.map((n) => n.slug)).toEqual([
      "calibrate-scanner",
      "calibrate-evaluator",
      "calibrate-profiler",
      "calibrate-installer",
      "calibrate-knowledge",
      "calibrate-best-practices",
      "calibrate-knowledge",
      "calibrate-best-practices",
      "completion-verifier",
    ]);
    expect(children.every((n) => n.kind === "agent")).toBe(true);
    // The skill owns its cost bucket (toolkit), not "direct conversation".
    expect(skills[0]!.ownerBucket).toBe("TK");

    const summary = composeSessionSummary(dag);
    expect(summary).not.toContain("no skill or agent invoked");
    expect(summary).toMatch(/^Ran \/calibrate with 9 sub-agents/);
  });

  it("/qa: the slash command and the `Skill` tool call are both skill nodes", async () => {
    const sid = "6f8798c2-0d3d-496f-9f53-a27d617dd6ed";
    primeDb(sid, ["qa-main.jsonl"]);
    const dag = await getSessionAgentDag(sid);
    const skills = dag.nodes.filter((n) => n.parentNodeId === null && (n.kind === "toolkit-skill" || n.kind === "claude-skill"));
    expect(skills.map((n) => n.slug)).toEqual(["qa", "revert-check"]);
    expect(composeSessionSummary(dag)).toMatch(/^Ran \/qa then \/revert-check/);
  });
});

// ─── Claude Code local commands are not skills (review N1) ────────────────────

describe("watcherSkillMarker — local commands", () => {
  it("ignores /model, /compact, /context, /clear; keeps real slash skills", async () => {
    const { watcherSkillMarker } = await import("../agent-dag/node-helpers");
    const prompt = (cmd: string) => ({
      spanName: "user.prompt", toolName: null, skillName: null, inputSummary: null,
      userPromptText: `<command-message>${cmd}</command-message>\n<command-name>/${cmd}</command-name>`,
    });
    for (const local of ["model", "compact", "context", "clear"]) {
      expect(watcherSkillMarker(prompt(local))).toBeNull();
    }
    expect(watcherSkillMarker(prompt("prime:qa"))).toBe("prime:qa");
    expect(watcherSkillMarker(prompt("code-review"))).toBe("code-review");
  });

  it("a /model switch mid-session does not split the /qa skill", async () => {
    const sid = "6f8798c2-0d3d-496f-9f53-a27d617dd6ed";
    primeDb(sid, ["qa-main.jsonl"]);
    // Insert a "/model" command prompt inside the /qa run (before the Skill call).
    const spans = selectResponses[3] as Record<string, unknown>[];
    const skillIdx = spans.findIndex((s) => s.spanName === "Skill");
    const at = spans[skillIdx - 1]!;
    spans.splice(skillIdx, 0, {
      ...at, spanId: "model-cmd", seq: 9999, spanName: "user.prompt", toolName: null, inputSummary: null,
      assistantText: null, userPromptText: "<command-message>model</command-message>\n<command-name>/model</command-name>",
    });
    const dag = await getSessionAgentDag(sid);
    const skills = dag.nodes.filter((n) => n.parentNodeId === null && (n.kind === "toolkit-skill" || n.kind === "claude-skill"));
    expect(skills.map((n) => n.slug)).toEqual(["qa", "revert-check"]);
  });
});
