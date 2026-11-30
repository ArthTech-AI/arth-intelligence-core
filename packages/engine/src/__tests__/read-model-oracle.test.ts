/**
 * SC-1: diff the read model's `--json` output (turns, costSplit, models, total,
 * cacheHitPct, labels, audit counters) against the independent Python oracle,
 * which carries its OWN hand-transcribed rate table. Floats compare to 1e-12
 * relative; everything else must match exactly.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTimelineFromTranscripts } from "../run-explorer/read-model.js";
import type { RunTimeline } from "../run-explorer/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "fixtures", "run-explorer");
const oracle = join(fixDir, "reference-turns.py");
const NOW = new Date("2026-11-29T00:00:00Z");

function project(tl: RunTimeline): unknown {
  const a = tl.quality.audit;
  return {
    audit: {
      apiErrorLines: a.apiErrorLines,
      cacheAnomalies: a.cacheAnomalies,
      missingTurns: a.missingTurns,
      unrecognizedLines: a.unrecognizedLines,
      usageDisagreements: a.usageDisagreements,
    },
    models: tl.models,
    total: tl.total,
    totalPartial: tl.totalPartial,
    turns: tl.turns.map((t) => ({
      index: t.index,
      messageId: t.messageId,
      model: t.model,
      isSidechain: t.isSidechain,
      provider: t.provider,
      tokens: t.tokens,
      cacheHitPct: t.cacheHitPct,
      cost: t.cost,
      costSplit: t.costSplit,
      traceLine: t.routing.traceLine,
    })),
    unregisteredModels: tl.unregisteredModels,
  };
}

/** Returns a list of differences (empty = identical within 1e-12 relative on numbers). */
export function diff(a: unknown, b: unknown, path = "$"): string[] {
  if (typeof a === "number" && typeof b === "number") {
    if (a === b) return [];
    const rel = Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b));
    return rel <= 1e-12 ? [] : [`${path}: ${a} != ${b} (rel ${rel})`];
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [`${path}: length ${a.length} != ${b.length}`];
    return a.flatMap((x, i) => diff(x, b[i], `${path}[${i}]`));
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.join("|") !== kb.join("|")) return [`${path}: keys ${ka.join(",")} != ${kb.join(",")}`];
    return ka.flatMap((k) => diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`));
  }
  return a === b ? [] : [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
}

function run(files: string[]): { ts: unknown; py: unknown } {
  const tl = buildTimelineFromTranscripts({
    sessionId: "s",
    transcripts: files.map((f) => ({ path: f, text: readFileSync(join(fixDir, f), "utf8"), mtimeMs: 0 })),
    now: NOW,
  });
  const py = JSON.parse(
    execFileSync("python3", ["-I", oracle, "--timeline", ...files.map((f) => join(fixDir, f))], {
      encoding: "utf8",
      maxBuffer: 1 << 26,
    }),
  ) as unknown;
  return { ts: JSON.parse(JSON.stringify(project(tl))) as unknown, py };
}

describe("diff helper", () => {
  it("tolerates 1e-12 relative on numbers and nothing else", () => {
    expect(diff({ a: 1 }, { a: 1 + 1e-13 })).toEqual([]);
    expect(diff({ a: 1 }, { a: 1 + 1e-9 })).not.toEqual([]);
    expect(diff({ a: "x" }, { a: "y" })).not.toEqual([]);
    expect(diff({ a: null }, { a: 0 })).not.toEqual([]);
  });
});

describe("SC-1: read model vs independent oracle (own rate table)", () => {
  const files = readdirSync(fixDir).filter((f) => f.endsWith(".jsonl"));
  const sets: string[][] = [
    ...files.map((f) => [f]),
    ["plain-multiline.jsonl", "subagent.jsonl"],
    ["eval-arm-main-on-claude.jsonl", "eval-arm-sidechain.jsonl"],
    ["chain-main.jsonl", "chain-sub.jsonl"],
  ];

  for (const set of sets) {
    it(`${set.join(" + ")}: zero diffs`, () => {
      const { ts, py } = run(set);
      expect(diff(ts, py)).toEqual([]);
    });
  }

  it("the fixtures exercise the required price paths", () => {
    const cost = (f: string) => run([f]).ts as ReturnType<typeof project> & { turns: { cost: { kind: string; label?: string; reason?: string; usd?: number } }[] };
    // Haiku 5.5 tier boundary
    const h = cost("haiku-tier.jsonl").turns.map((t) => t.cost.usd!);
    expect(h[1]!).toBeGreaterThan(h[0]! * 3);
    // fast: opus-5-5 1M/1M = $48 vs standard $24; unpublished fast is na
    const f = cost("fast-priced.jsonl").turns;
    expect(f[0]!.cost.usd).toBeCloseTo(48, 9);
    expect(f[1]!.cost.usd).toBeCloseTo(24, 9);
    expect(f[4]!.cost).toEqual({ kind: "na", reason: "fast_rate_unpublished" });
    // unsplit cache write => estimate label
    const c = cost("cache-anomalies.jsonl").turns;
    expect(c[5]!.cost).toMatchObject({ kind: "usd", label: "estimate" });
    expect(c[0]!.cost).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(c[1]!.cost).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(c[2]!.cost).toEqual({ kind: "na", reason: "cache_creation_missing" });
    expect(c[3]!.cost).toEqual({ kind: "na", reason: "cache_read_missing" });
    // Fireworks na cache write, local0, unknown
    const w = cost("fireworks-na.jsonl").turns;
    expect(w[0]!.cost).toEqual({ kind: "na", reason: "cache_write_rate_unpublished" });
    expect(w[1]!.cost).toMatchObject({ kind: "usd", label: "estimate" });
    expect(w[2]!.cost).toEqual({ kind: "local0" });
    expect(w[3]!.cost).toEqual({ kind: "local0" });
    expect(cost("unregistered-models.jsonl").turns.some((t) => t.cost.kind === "unknown")).toBe(true);
  });
});
