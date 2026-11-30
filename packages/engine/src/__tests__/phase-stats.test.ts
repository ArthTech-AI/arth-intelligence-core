/**
 * Property-based + example tests for runs/phase-stats.ts (the pure stat-extraction
 * concern split out of runner.ts in tech-debt-god-objects.md US-3).
 *
 * These pin the CURRENT behavior of the extractors as invariants — fast-check explores
 * thousands of inputs the example suite (runner-events-91) never would, so the
 * decomposition can't silently change a parsing edge case.
 */

import { describe, it, expect } from "vitest";
import fc from "fast-check";

import {
  makePhaseStats,
  summarizeToolInput,
  extractPrUrl,
  extractPlanSummary,
  extractTestCount,
  extractTestFailures,
  extractCommitCount,
  extractBranch,
  type PhaseStats,
} from "../runs/phase-stats.js";

function statsWith(over: Partial<PhaseStats>): PhaseStats {
  return { ...makePhaseStats(), ...over };
}

const PR_URL_RE = /https:\/\/github\.com\/[^\s"')]+\/pull\/\d+/;
const SLUG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-".split("");
const slug = fc
  .array(fc.constantFrom(...SLUG_CHARS), { minLength: 1, maxLength: 12 })
  .map((a) => a.join(""));

describe("phase-stats — summarizeToolInput (property)", () => {
  it("is total: never throws and always returns a string, for any tool + any input", () => {
    fc.assert(
      fc.property(fc.string(), fc.object(), (toolName, input) => {
        const out = summarizeToolInput(toolName, input as Record<string, unknown>);
        return typeof out === "string";
      }),
    );
  });

  it("Bash summaries are <= 80 chars and contain no newlines", () => {
    fc.assert(
      fc.property(fc.string(), (cmd) => {
        const out = summarizeToolInput("Bash", { command: cmd });
        return out.length <= 80 && !out.includes("\n");
      }),
    );
  });

  it("WebFetch / WebSearch summaries are <= 80 chars", () => {
    fc.assert(
      fc.property(fc.constantFrom("WebFetch", "WebSearch"), fc.string(), (tool, s) => {
        const key = tool === "WebFetch" ? "url" : "query";
        return summarizeToolInput(tool, { [key]: s }).length <= 80;
      }),
    );
  });

  it("Read/Write/Edit return the path basename (no directory separators) when no line is given", () => {
    fc.assert(
      fc.property(fc.array(slug, { minLength: 1, maxLength: 6 }), (segs) => {
        const filePath = "/" + segs.join("/");
        const out = summarizeToolInput("Read", { file_path: filePath });
        return out === segs[segs.length - 1] && !out.includes("/");
      }),
    );
  });

  // Example checks for the documented branches.
  it("examples: known tool summaries", () => {
    expect(summarizeToolInput("Read", { file_path: "/repo/src/api/auth.py" })).toBe("auth.py");
    expect(summarizeToolInput("Read", { file_path: "/repo/x.ts", start_line: 12 })).toBe("x.ts:12");
    expect(summarizeToolInput("Grep", { pattern: "useAuth", path: "src/" })).toBe("useAuth in src/");
    expect(summarizeToolInput("Glob", {})).toBe("(glob)");
    expect(summarizeToolInput("UnknownTool", {})).toBe("(no input)");
    expect(summarizeToolInput("UnknownTool", { a: 1, b: 2 })).toBe("{a, b}");
  });
});

describe("phase-stats — extractors (property)", () => {
  it('extractTestCount reads "<N> passed" back as N', () => {
    fc.assert(
      fc.property(fc.nat({ max: 99_999 }), fc.string(), (n, prefix) => {
        const stats = statsWith({ lastBashResults: [`${prefix}\n${n} passed`] });
        // The regex matches the first "<digits> passed". Guard against the prefix
        // itself containing a "<d+> passed" / "Tests: <d+>" match.
        fc.pre(!/(\d+)\s+passed/i.test(prefix) && !/Tests?:\s*(\d+)/i.test(prefix));
        return extractTestCount(stats) === n;
      }),
    );
  });

  it('extractTestFailures reads "<N> failed" back as N', () => {
    fc.assert(
      fc.property(fc.nat({ max: 99_999 }), (n) => {
        const stats = statsWith({ lastBashResults: [`${n} failed`] });
        return extractTestFailures(stats) === n;
      }),
    );
  });

  it('extractTestFailures returns 0 for a "<N> passed" line with no "failed"', () => {
    fc.assert(
      fc.property(fc.nat({ max: 99_999 }), (n) => {
        const stats = statsWith({ lastBashResults: [`${n} passed`] });
        return extractTestFailures(stats) === 0;
      }),
    );
  });

  it("extractPrUrl round-trips an embedded GitHub PR URL (first match wins)", () => {
    const prUrl = fc
      .tuple(slug, slug, fc.integer({ min: 1, max: 999_999 }))
      .map(([org, repo, n]) => `https://github.com/${org}/${repo}/pull/${n}`);
    fc.assert(
      fc.property(prUrl, fc.string(), (url, trailing) => {
        // Space-separate so the `[^\s"')]+` class stops at the URL boundary.
        const stats = statsWith({ assistantTexts: [`opened ${url} ${trailing}`] });
        return extractPrUrl(stats) === url;
      }),
    );
  });

  it("extractPrUrl returns null when no PR URL is present anywhere", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string().filter((s) => !PR_URL_RE.test(s)), { maxLength: 4 }),
        fc.array(fc.string().filter((s) => !PR_URL_RE.test(s)), { maxLength: 4 }),
        (texts, bash) => {
          const stats = statsWith({ assistantTexts: texts, lastBashResults: bash });
          return extractPrUrl(stats) === null;
        },
      ),
    );
  });

  it("extractBranch reads an 'On branch <b>' line", () => {
    fc.assert(
      fc.property(slug, (branch) => {
        const stats = statsWith({ lastBashResults: [`On branch ${branch}`] });
        return extractBranch(stats) === branch;
      }),
    );
  });

  // Example checks.
  it("examples: extractors over canonical phase output", () => {
    expect(extractPlanSummary(statsWith({ assistantTexts: ["intro\n## My Plan\nbody"] }))).toBe("My Plan");
    expect(extractCommitCount(statsWith({ lastBashResults: ["[main 1a2b3c4] msg"] }))).toBe(1);
    expect(extractTestCount(statsWith({ lastBashResults: ["Tests: 23 passed"] }))).toBe(23);
    expect(extractPrUrl(statsWith({}))).toBeNull();
    expect(extractBranch(statsWith({}))).toBeNull();
  });
});

describe("phase-stats — makePhaseStats", () => {
  it("returns a fresh, independent accumulator each call (no shared mutable refs)", () => {
    const a = makePhaseStats();
    const b = makePhaseStats();
    a.filesWritten.add("x");
    a.bashCount = 5;
    a.assistantTexts.push("t");
    a.agentsSpawned.push({ subagentType: "qa", description: "d" });
    expect(b.filesWritten.size).toBe(0);
    expect(b.bashCount).toBe(0);
    expect(b.assistantTexts).toHaveLength(0);
    expect(b.agentsSpawned).toHaveLength(0);
    expect(a.filesWritten).not.toBe(b.filesWritten);
  });
});
