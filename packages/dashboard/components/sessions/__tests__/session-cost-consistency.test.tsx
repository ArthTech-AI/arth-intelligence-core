/**
 * session-cost-consistency.test.tsx — F4.
 *
 * The Run Explorer's list-price figure is the headline on the session page.
 * Every dollar figure from the legacy tier-rate path is secondary and carries
 * the label "legacy tier rate". This test:
 *   1. renders every legacy cost surface we can mount in jsdom plus the explorer
 *      and walks the DOM: each "$" text node must sit inside a labelled legacy
 *      node ([data-legacy-cost], which always carries "legacy tier rate") or an
 *      explorer cost node; each attribute containing "$" must name its basis;
 *   2. statically scans every component that formats a legacy cost and requires
 *      the call to be wrapped (LegacyCost / legacyText) on the same line, so a
 *      surface we cannot mount here (DAG nodes, report, trace tab) cannot regress;
 *   3. checks token totals agree between the legacy panel and the explorer.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RunTimeline, TurnRow } from "@arth/engine";
import type { SessionSegmentRow } from "@/lib/sessions-shared";
import type { SessionOwnerCostRollup, SkillCostAttribution } from "@/lib/queries-cost-rollup";
import { makeTimeline } from "../../run-explorer/__tests__/fixtures";
import { LEGACY_COST_ALLOWLIST } from "./legacy-cost-allowlist";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

const { CostBreakdown } = await import("../cost-breakdown");
const { SkillCostBreakdown } = await import("../skill-cost-breakdown");
const { OwnerCostCrosstab, OwnerCostNarrative } = await import("../owner-cost-crosstab");
const { SegmentCard } = await import("../segment-card");
const { MetricsRow } = await import("@/components/waterfall/narrative/metrics-row");
const { TurnTimeline } = await import("../../run-explorer/turn-timeline");
const { InsightsStrip } = await import("../insights-strip");
const { ExplainSessionButton } = await import("../explain-session-button");

// ─── jsdom layout stubs (virtualized list) ────────────────────────────────────

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 100_000 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1000 });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.history.replaceState(null, "", "/sessions/s1");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const timeline: RunTimeline = makeTimeline(12);

const costRows = [
  { query_source: "main", model: "claude-sonnet-5-5", cost_usd: 1.5, tokens_in: 1200, tokens_out: 340, calls: 6 },
  { query_source: "subagent", model: "claude-haiku-5-5", cost_usd: 0.04, tokens_in: 800, tokens_out: 90, calls: 6 },
];

const skillCost: SkillCostAttribution = {
  totalUsd: 2.25,
  rows: [
    { skill: "plan", model: "claude-sonnet-5-5", costUsd: 1.75 },
    { skill: null, model: "claude-haiku-5-5", costUsd: 0.5 },
  ],
} as unknown as SkillCostAttribution;

const rollup: SessionOwnerCostRollup = {
  cells: [
    { ownerBucket: "TK", modelTier: "sonnet", costUsd: 3.2, correlatedCostUsd: 0.4, inputTok: 1, outputTok: 1, cacheWriteTok: 0, cacheReadTok: 0, factCount: 2 },
    { ownerBucket: "CC", modelTier: "sonnet", costUsd: 1.1, correlatedCostUsd: null, inputTok: 1, outputTok: 1, cacheWriteTok: 0, cacheReadTok: 0, factCount: 1 },
  ],
  ownerTotals: [
    { ownerBucket: "TK", costUsd: 3.2, correlatedCostUsd: 0.4, inputTok: 1, outputTok: 1, cacheWriteTok: 0, cacheReadTok: 0, factCount: 2 },
    { ownerBucket: "CC", costUsd: 1.1, correlatedCostUsd: null, inputTok: 1, outputTok: 1, cacheWriteTok: 0, cacheReadTok: 0, factCount: 1 },
  ],
  modelTotals: [{ modelTier: "sonnet", costUsd: 4.3, factCount: 3 }],
  grandTotalCostUsd: 4.3,
  grandTotalFactCount: 3,
  mixedRegistry: false,
  registryVersions: [1],
  hasUnattributed: false,
};

const segment = {
  id: "seg1",
  sessionId: "s1",
  projectId: "p",
  segmentIdx: 0,
  startedAt: new Date("2026-11-01T10:00:00Z"),
  endedAt: new Date("2026-11-01T10:05:00Z"),
  lastActivityAt: new Date("2026-11-01T10:05:00Z"),
  boundaryReason: "session_start",
  spanCount: 12,
  traceIdsCsv: null,
  costUsd: 0.37,
  durationMs: 300_000,
  dominantSkill: null,
  manualOverride: 0,
  segmentationSource: "backfill",
  createdAt: new Date(),
  updatedAt: new Date(),
} as unknown as SessionSegmentRow;

// ─── DOM audit ────────────────────────────────────────────────────────────────

const EXPLORER_OR_LEGACY = "[data-legacy-cost],[data-cost-kind],[data-explorer-cost]";

function unlabelledDollarNodes(root: HTMLElement): string[] {
  const bad: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent ?? "";
    if (!text.includes("$")) continue;
    if (text.includes("legacy tier rate")) continue; // inline label in the same string (legacyText)
    const el = n.parentElement;
    if (!el?.closest(EXPLORER_OR_LEGACY)) bad.push(`text "${text.trim()}" in <${el?.tagName.toLowerCase()}>`);
  }
  for (const el of root.querySelectorAll("*")) {
    for (const attr of ["title", "aria-label"]) {
      const v = el.getAttribute(attr);
      if (v && v.includes("$") && !/legacy tier rate|list-price/i.test(v)) bad.push(`${attr}="${v}"`);
    }
  }
  // every legacy node must actually carry the label (visible or sr-only)
  for (const el of root.querySelectorAll("[data-legacy-cost]")) {
    if (!(el.textContent ?? "").includes("legacy tier rate")) bad.push(`legacy node without label: ${el.textContent}`);
  }
  return bad;
}

describe("session page cost labelling (F4)", () => {
  it("CostBreakdown (attribution and model-only): every legacy $ is labelled", () => {
    const { container, unmount } = render(<CostBreakdown data={{ service_name: "claude-code", rows: costRows }} />);
    fireEvent.click(container.querySelector("button")!);
    expect(container.textContent).toContain("$");
    expect(unlabelledDollarNodes(container)).toEqual([]);
    unmount();

    const modelOnly = render(
      <CostBreakdown data={{ service_name: "claude-code", rows: costRows.map((r) => ({ ...r, query_source: "unknown" })) }} />,
    );
    fireEvent.click(modelOnly.container.querySelector("button")!);
    expect(modelOnly.getByTestId("cost-breakdown-model-only")).toBeInTheDocument();
    expect(unlabelledDollarNodes(modelOnly.container)).toEqual([]);
  });

  it("SkillCostBreakdown: every legacy $ is labelled", () => {
    const { container } = render(<SkillCostBreakdown data={skillCost} />);
    fireEvent.click(container.querySelector("button")!);
    expect(container.textContent).toContain("$");
    expect(unlabelledDollarNodes(container)).toEqual([]);
  });

  it("OwnerCostCrosstab and the narrative sentence: every legacy $ is labelled", () => {
    const { container } = render(
      <div>
        <OwnerCostNarrative ownerTotals={rollup.ownerTotals} />
        <OwnerCostCrosstab rollup={rollup} registrySyncedAt="2026-11-01" initialOpen />
      </div>,
    );
    expect(container.textContent).toContain("$");
    expect(unlabelledDollarNodes(container)).toEqual([]);
  });

  it("SegmentCard and MetricsRow: every legacy $ is labelled", () => {
    const seg = render(<SegmentCard segment={segment} />);
    expect(seg.container.textContent).toContain("$");
    expect(unlabelledDollarNodes(seg.container)).toEqual([]);
    seg.unmount();
    const row = render(
      <MetricsRow
        metrics={{ duration: "5m", agentCount: 1, toolCallCount: 2, failureCount: 0, costTier: "low" }}
        costUsd={0.42}
      />,
    );
    expect(row.container.textContent).toContain("$0.42");
    expect(unlabelledDollarNodes(row.container)).toEqual([]);
  });

  it("the Run Explorer (header, rows, expanded detail, chart tables) has no unlabelled $", () => {
    const { container } = render(<TurnTimeline timeline={timeline} />);
    fireEvent.click(screen.getByTestId("turn-row-2"));
    expect(container.textContent).toContain("$");
    expect(unlabelledDollarNodes(container)).toEqual([]);
  });

  it("an absent legacy figure renders a labelled dash with no fake $", () => {
    const row = render(
      <MetricsRow metrics={{ duration: "5m", agentCount: 1, toolCallCount: 2, failureCount: 0, costTier: "low" }} costUsd={null} />,
    );
    const node = row.container.querySelector("[data-legacy-cost]");
    expect(node).not.toBeNull();
    expect(node?.textContent).toContain("—");
    expect(node?.textContent).toContain("legacy tier rate");
    expect(row.container.textContent).not.toContain("$");
    expect(unlabelledDollarNodes(row.container)).toEqual([]);
  });
});

// ─── Token totals agree between the legacy panel and the explorer ─────────────

function fmtTok(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return v.toFixed(0);
}

describe("token totals", () => {
  it("legacy model-only panel and explorer strip report the same input/output tokens", () => {
    // Build the explorer turns from the SAME token facts as the legacy rows.
    const perTurn: Pick<TurnRow["tokens"], "input" | "output">[] = [
      { input: 400, output: 100 },
      { input: 500, output: 120 },
      { input: 300, output: 110 },
      { input: 600, output: 100 },
    ];
    const tl = makeTimeline(4);
    tl.turns = tl.turns.map((t, i) => ({
      ...t,
      tokens: { ...t.tokens, cacheRead: 0, cacheCreation: 0, input: perTurn[i]!.input, output: perTurn[i]!.output },
    }));
    const totalIn = perTurn.reduce((s, t) => s + t.input, 0);
    const totalOut = perTurn.reduce((s, t) => s + t.output, 0);

    const legacy = render(
      <CostBreakdown
        data={{
          service_name: "claude-code",
          rows: [{ query_source: "unknown", model: "claude-sonnet-5-5", cost_usd: 1, tokens_in: totalIn, tokens_out: totalOut, calls: 4 }],
        }}
      />,
    );
    fireEvent.click(legacy.container.querySelector("button")!);
    const legacyText = legacy.container.textContent ?? "";
    expect(legacyText).toContain(fmtTok(totalIn));
    expect(legacyText).toContain(fmtTok(totalOut));
    legacy.unmount();

    render(<TurnTimeline timeline={tl} />);
    const strip = screen.getByTestId("quality-tokens").textContent ?? "";
    expect(strip).toContain(`in ${totalIn.toLocaleString("en-US")}`);
    expect(strip).toContain(`out ${totalOut.toLocaleString("en-US")}`);
    expect(totalIn).toBe(1800);
    expect(totalOut).toBe(430);
  });
});

// ─── Static guard for surfaces that cannot be mounted here ────────────────────

const CALL = /\b(formatCost|fmtCost|formatSegmentCost|_formatCost|_sharedFormatCost)\(/;
const root = resolve(__dirname, "../..");

// Every .tsx under app/sessions (including the segments route) is on a session page.
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".tsx") && !dir.includes("__tests__") ? [join(dir, e.name)] : [],
  );
}
const SCANNED = [
  ...readdirSync(join(root, "sessions")).filter((f) => f.endsWith(".tsx")).map((f) => join(root, "sessions", f)),
  join(root, "waterfall/narrative/metrics-row.tsx"),
  ...walk(resolve(__dirname, "../../../app/sessions")),
];

// Lines that format a legacy figure but are labelled where the string is rendered.
const LABELLED_AT_USE: { file: string; contains: string; wrappedAs: string; why: string }[] = [
  {
    file: "owner-cost-crosstab.tsx",
    contains: "const cost = fmtCost(r.costUsd);",
    wrappedAs: '<LegacyCost variant="full">{sentence}</LegacyCost>',
    why: "buildOwnerNarrativeSentence returns a pure string; OwnerCostNarrative wraps the whole sentence in <LegacyCost variant=full>",
  },
  {
    file: "agent-dag-canvas.tsx",
    contains: "const totalCost = dag.totalCostUsd",
    wrappedAs: "<LegacyCost>{totalCost}</LegacyCost>",
    why: "the string is rendered once, inside LegacyCost",
  },
];

describe("static guard: every legacy cost call is wrapped", () => {
  it("scans the expected surfaces", () => {
    expect(SCANNED.length).toBeGreaterThan(10);
    expect(SCANNED.some((f) => f.includes("segments"))).toBe(true);
  });

  it("every labelled-at-use exception really is wrapped where it renders", () => {
    for (const a of LABELLED_AT_USE) {
      const file = SCANNED.find((f) => f.endsWith(a.file));
      expect(file, a.file).toBeDefined();
      expect(readFileSync(file!, "utf8"), `${a.file}: ${a.why}`).toContain(a.wrappedAs);
    }
  });

  it("no formatter call renders without LegacyCost / legacyText on the same line", () => {
    const violations: string[] = [];
    for (const file of SCANNED) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!CALL.test(line)) return;
        if (/^\s*(export\s+)?(async\s+)?function\s/.test(line) || /^\s*return\s/.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (/\bimport\b/.test(line)) return;
        if (line.includes("LegacyCost") || line.includes("legacyText(")) return;
        if (LABELLED_AT_USE.some((a) => file.endsWith(a.file) && line.includes(a.contains))) return;
        violations.push(`${file.split("/components/")[1]}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(violations).toEqual([]);
  });
});

// ─── Mounted tests: server-built / free-form strings with "$" ─────────────────

describe("server-built strings that embed a legacy $ are labelled when mounted", () => {
  it("InsightsStrip: title, metric, description and suggestion", () => {
    const { container } = render(
      <InsightsStrip
        insights={[
          {
            id: "i1",
            severity: "concern",
            title: "Top spender used $12.40",
            description: "/plan was 72% of total spend ($12.40). Most other work units ran much cheaper.",
            suggestion: "Cap /plan below $5.00",
            metric: "$12.40",
          },
        ]}
      />,
    );
    expect(container.textContent).toContain("$12.40");
    expect(unlabelledDollarNodes(container)).toEqual([]);
    expect(container.querySelectorAll("[data-legacy-cost]").length).toBe(4);
  });

  it("InsightsStrip leaves $-free insight text untouched", () => {
    const { container } = render(
      <InsightsStrip insights={[{ id: "i2", severity: "good", title: "Fast run", description: "Finished in 2m", suggestion: null }]} />,
    );
    expect(container.querySelector("[data-legacy-cost]")).toBeNull();
  });

  it("ExplainSessionButton: an LLM explanation that quotes a cost is labelled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ explanation: "The session cost $3.20, mostly in /plan." }) }),
    );
    const { container, findByTestId } = render(<ExplainSessionButton sessionId="s1" autoLoad />);
    await findByTestId("session-explanation");
    expect(container.textContent).toContain("$3.20");
    expect(unlabelledDollarNodes(container)).toEqual([]);
  });

  it("OwnerCostNarrative (server-built sentence) is one labelled legacy node", () => {
    const { container } = render(<OwnerCostNarrative ownerTotals={rollup.ownerTotals} />);
    const node = container.querySelector('[data-testid="owner-cost-narrative"] [data-legacy-cost]');
    expect(node).not.toBeNull();
    expect(node?.textContent).toContain("$3.20");
    expect(node?.textContent).toContain("legacy tier rate");
  });
});

// ─── Second guard: "$"-producing code that skips the named formatters ─────────

const DOLLAR_PATTERNS: RegExp[] = [
  /\$\$\{/, // a literal "$" followed by an interpolation
  /["'`]\$["'`]/, // "$" concatenation
  /["'`]<?\$[0-9]/, // literal amounts such as "$0.00" or "<$0.01"
  /Intl\.NumberFormat/,
  /currency\s*:/,
  /toLocaleString\([^)]*currency/,
];
const pkg = resolve(__dirname, "../../..");

function walkSrc(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "node_modules" ? [] : walkSrc(full);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) ? [full] : [];
  });
}

interface Hit {
  rel: string;
  line: number;
  text: string;
}

function findDollarHits(): Hit[] {
  const hits: Hit[] = [];
  // `.ee` is the generated team overlay (apply-ee-overlay.mjs); scanned when present.
  const dirs = ["components", "app", "lib", ".ee"].filter((d) => existsSync(join(pkg, d)));
  for (const dir of dirs) {
    for (const file of walkSrc(join(pkg, dir))) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((text, i) => {
          const t = text.trim();
          if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
          if (DOLLAR_PATTERNS.some((rx) => rx.test(text))) hits.push({ rel: file.slice(pkg.length + 1), line: i + 1, text: t });
        });
    }
  }
  return hits;
}

describe("second guard: $-producing code outside the named formatters", () => {
  const hits = findDollarHits();
  const matches = (h: Hit, a: { file: string; contains?: string }) =>
    h.rel.endsWith(a.file) && (!a.contains || h.text.includes(a.contains));

  it("finds the known formatters (the scan is live)", () => {
    expect(hits.length).toBeGreaterThan(10);
    expect(hits.some((h) => h.rel === "lib/format-currency.ts")).toBe(true);
  });

  it("every hit is on the allowlist", () => {
    const bad = hits.filter((h) => !LEGACY_COST_ALLOWLIST.some((a) => matches(h, a)));
    expect(bad.map((h) => `${h.rel}:${h.line}: ${h.text}`)).toEqual([]);
  });

  it("every allowlist entry has a reason and still matches something (no stale entries)", () => {
    const team = existsSync(join(pkg, ".ee"));
    for (const a of LEGACY_COST_ALLOWLIST) {
      expect(a.reason.trim().length, a.file).toBeGreaterThan(10);
      if (a.teamOnly && !team) continue;
      expect(hits.some((h) => matches(h, a)), `stale allowlist entry: ${a.file}`).toBe(true);
    }
  });
});
