import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { extractTurns, extractTurnsFromRecords, canonicalJson, ROUTING_PREFIX } from "../run-explorer/extract-turns.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "fixtures", "run-explorer");
const load = (n: string): string => readFileSync(join(fixDir, n), "utf8");

describe("extractTurns: grain and last-line-wins", () => {
  const r = extractTurns(load("plain-multiline.jsonl"));

  it("collapses repeated message.id into one turn, in first-seen order", () => {
    expect(r.turns.map((t) => t.messageId)).toEqual(["msg_A01", "msg_A02", "msg_A03"]);
  });

  it("last line wins for usage, first/last timestamps differ", () => {
    const a = r.turns[0]!;
    expect(a.output).toBe(500);
    expect(a.tsFirst).not.toBe(a.tsLast);
    expect(a.requestId).toBe("req_A01");
    expect(a.cacheWrite5m).toBe(1000);
    expect(a.cacheWrite1h).toBe(2000);
    expect(a.cacheCreation).toBe(3000);
  });

  it("captures the verbatim routing line even when not on the last line", () => {
    expect(r.turns[0]!.routingLine).toBe(
      "\u{1F500} Routing: backend change → python-backend agent (Sonnet, 10x)",
    );
    expect(r.turns[0]!.routingLine!.startsWith(ROUTING_PREFIX)).toBe(true);
  });

  it("routing is by literal line prefix only (indented line is not matched)", () => {
    expect(r.turns[1]!.routingLine).toBeNull();
    expect(r.turns[2]!.routingLine).toBeNull();
  });

  it("skips synthetic assistant lines but counts them", () => {
    expect(r.syntheticSkipped).toBe(1);
    expect(r.turns.some((t) => t.model === "<synthetic>")).toBe(false);
  });

  it("reports nothing unrecognized and no chain breaks on a clean file", () => {
    expect(r.unrecognized).toEqual([]);
    expect(r.chainBreaks).toBe(0);
  });

  it("does not retain any message body text", () => {
    expect(JSON.stringify(r)).not.toContain("hello");
    expect(JSON.stringify(r)).not.toContain("no route here");
  });
});

describe("extractTurns: old transcript without the 5m/1h split", () => {
  it("returns null split and keeps the total", () => {
    const r = extractTurns(load("old-no-split.jsonl"));
    expect(r.turns).toHaveLength(2);
    expect(r.turns[0]).toMatchObject({ cacheCreation: 300, cacheWrite5m: null, cacheWrite1h: null });
    expect(r.turns[1]).toMatchObject({ cacheCreation: 0, cacheWrite5m: null, cacheWrite1h: null });
  });
});

describe("extractTurns: subagent file", () => {
  it("marks sidechain turns", () => {
    const r = extractTurns(load("subagent.jsonl"));
    expect(r.turns).toHaveLength(2);
    expect(r.turns.every((t) => t.isSidechain)).toBe(true);
    expect(r.turns[0]!.requestId).toBe("req_C01");
  });
});

describe("extractTurns: malformed input fails visibly", () => {
  const r = extractTurns(load("malformed.jsonl"));

  it("keeps the good turn", () => {
    expect(r.turns.map((t) => t.messageId)).toEqual(["msg_F01", "msg_F05"]);
  });

  it("reports each bad line with a reason and line number", () => {
    expect(r.unrecognized).toEqual([
      { line: 3, reason: "invalid_json", assistant: false },
      { line: 4, reason: "not_an_object", assistant: false },
      { line: 5, reason: "missing_usage", assistant: true },
      { line: 6, reason: "invalid_usage", assistant: true },
      { line: 7, reason: "missing_timestamp", assistant: true },
    ]);
  });

  it("counts the parentUuid chain break", () => {
    expect(r.chainBreaks).toBe(1);
  });

  it("handles CRLF and empty input", () => {
    expect(extractTurns("").turns).toEqual([]);
    const crlf = load("old-no-split.jsonl").replace(/\n/g, "\r\n");
    expect(extractTurns(crlf).turns).toHaveLength(2);
  });
});

describe("extractTurns vs independent Python oracle (byte diff)", () => {
  const oracle = join(fixDir, "reference-turns.py");
  const files = readdirSync(fixDir).filter((f) => f.endsWith(".jsonl"));

  it("has fixtures", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  for (const f of files) {
    it(`${f}: zero diffs`, () => {
      const ts = canonicalJson(extractTurns(load(f)));
      const py = execFileSync("python3", ["-I", oracle, "--extract", join(fixDir, f)], { encoding: "utf8" });
      expect(ts).toBe(py);
    });
  }
});

describe("extractTurnsFromRecords (watcher slice path)", () => {
  it("gives the same turns as the text path for every fixture", () => {
    for (const f of readdirSync(fixDir).filter((n) => n.endsWith(".jsonl"))) {
      const text = load(f);
      const records = text
        .split("\n")
        .filter((l) => l.trim() !== "")
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as unknown];
          } catch {
            return [];
          }
        });
      expect(extractTurnsFromRecords(records).turns, f).toEqual(extractTurns(text).turns);
    }
  });
});
