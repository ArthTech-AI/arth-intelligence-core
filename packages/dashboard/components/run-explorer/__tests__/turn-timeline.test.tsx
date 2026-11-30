/**
 * turn-timeline.test.tsx — Run Explorer timeline (Phase 5 / F1).
 *
 * jsdom has no layout engine, so offsetHeight/offsetWidth are stubbed on
 * HTMLElement.prototype (the same trick span-waterfall.test.tsx uses) and a
 * ResizeObserver stub is installed. Viewport height is switched per test: tall
 * enough to mount every row, or a realistic 600px to prove windowing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import axe from "axe-core";
import type { RunTimeline } from "@arth/engine";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

import { makeTimeline } from "./fixtures";

const { TurnTimeline } = await import("../turn-timeline");

// ─── jsdom layout stubs ───────────────────────────────────────────────────────

let viewportHeight = 100_000;
const origHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const origWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).dataset.testid === "turn-timeline-viewport" ? viewportHeight : 44;
    },
  });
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
  if (origHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origHeight);
  if (origWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origWidth);
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("TurnTimeline", () => {
  it("renders a 500-turn fixture with the header sentence, attribution and rate version", () => {
    render(<TurnTimeline timeline={makeTimeline(500)} />);
    expect(screen.getAllByTestId("turn-row").length).toBe(500);
    const summary = screen.getByTestId("run-explorer-summary");
    expect(summary).toHaveTextContent("$12.50");
    expect(summary).toHaveTextContent("list-price estimate, not billed");
    expect(summary).toHaveTextContent("2 models");
    expect(summary).toHaveTextContent("proxy (subagents)");
    expect(summary).toHaveTextContent("Live");
    const attribution = screen.getByTestId("run-explorer-attribution");
    expect(attribution).toHaveTextContent("3 exact · 2 window · 1 unattributed");
    expect(attribution).toHaveTextContent("Rates 2026-11-01 (2026-11-01)");
    // every row carries a routing-reason chip
    for (let i = 0; i < 500; i += 97) expect(screen.getByTestId(`turn-reason-${i}`)).toBeInTheDocument();
  });

  it("virtualizes: a 600px viewport mounts far fewer than 500 rows", () => {
    viewportHeight = 600;
    try {
      render(<TurnTimeline timeline={makeTimeline(500)} />);
      const mounted = screen.getAllByTestId("turn-row").length;
      expect(mounted).toBeGreaterThan(0);
      expect(mounted).toBeLessThan(60);
    } finally {
      viewportHeight = 100_000;
    }
  });

  it("uses native disclosure buttons, not role=grid", () => {
    const { container } = render(<TurnTimeline timeline={makeTimeline(20)} />);
    expect(container.querySelector('[role="grid"]')).toBeNull();
    const btn = screen.getByTestId("turn-row-3");
    expect(btn.tagName).toBe("BUTTON");
    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("turn-detail-mount")).toBeInTheDocument();
    expect(window.location.search).toContain("open=3");
  });

  it("status shows an em dash when there is no error source, never 'ok'", () => {
    render(<TurnTimeline timeline={makeTimeline(10)} />);
    expect(screen.getByTestId("turn-status-1")).toHaveTextContent("—");
    expect(screen.getByTestId("turn-status-1")).not.toHaveTextContent(/ok/i);
    expect(screen.getByTestId("turn-status-5")).toHaveTextContent("overloaded");
  });

  it("filters by errors / reason / model and clears them, mirrored in the URL", () => {
    render(<TurnTimeline timeline={makeTimeline(100)} />);
    fireEvent.click(screen.getByTestId("chip-errors"));
    expect(screen.getAllByTestId("turn-row").length).toBe(2); // turns 5 and 55
    expect(window.location.search).toContain("errors=1");
    fireEvent.click(screen.getByText("Clear filters"));
    expect(screen.getAllByTestId("turn-row").length).toBe(100);

    fireEvent.change(screen.getByTestId("filter-reason"), { target: { value: "repoint" } });
    expect(screen.getAllByTestId("turn-row").length).toBe(20);
    fireEvent.change(screen.getByTestId("filter-model"), { target: { value: "claude-haiku-5-5" } });
    expect(window.location.search).toContain("model=claude-haiku-5-5");
    expect(screen.getByTestId("turn-count")).toHaveTextContent(/of 100 turns/);
  });

  it("restores filters and expansion from the URL", () => {
    window.history.replaceState(null, "", "/sessions/s1?errors=1&open=5");
    render(<TurnTimeline timeline={makeTimeline(100)} />);
    expect(screen.getAllByTestId("turn-row").length).toBe(2);
    expect(screen.getByTestId("turn-row-5")).toHaveAttribute("aria-expanded", "true");
  });

  it("sorts by latency, slowest first, with n/a latencies last", () => {
    render(<TurnTimeline timeline={makeTimeline(10)} />);
    fireEvent.change(screen.getByTestId("sort-select"), { target: { value: "latency" } });
    const order = screen.getAllByTestId("turn-row").map((li) => within(li).getByRole("button").getAttribute("data-testid"));
    expect(order[0]).toBe("turn-row-8"); // 108ms, the slowest with a measured latency
    expect(order[order.length - 1]).toBe("turn-row-9"); // n/a rows sink, ordered by turn index
    expect(window.location.search).toContain("sort=latency");
  });

  it("renders the first-run state with an ingest hint and no list", () => {
    render(<TurnTimeline timeline={makeTimeline(0)} />);
    expect(screen.getByTestId("run-explorer-first-run")).toHaveTextContent("arth record all");
    expect(screen.queryByTestId("turn-timeline-viewport")).toBeNull();
  });

  it("renders a StateNotice for each degraded state", () => {
    const t = makeTimeline(5, {
      logsExporter: "off",
      unregisteredModels: ["mystery-9"],
      totalPartial: true,
      total: { kind: "unknown", reason: "unregistered_model" },
    });
    t.quality.audit.unrecognizedLines = 3;
    t.quality.audit.apiErrorLines = 2;
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("notice-logs-exporter-off")).toBeInTheDocument();
    expect(screen.getByTestId("notice-unregistered")).toHaveTextContent("mystery-9");
    expect(screen.getByTestId("notice-audit")).toHaveTextContent("3 unrecognized transcript lines");
    expect(screen.getByTestId("notice-audit")).toHaveTextContent("2 API error lines");
    expect(screen.getByTestId("run-explorer-audit-text")).toHaveTextContent("2 API error lines");
    expect(screen.getByTestId("run-explorer-summary")).toHaveTextContent("price unknown");
    expect(screen.getByTestId("run-explorer-summary")).toHaveTextContent("partial");
  });

  it("shows 'mode unknown' (never direct) and no audit footer when clean", () => {
    render(<TurnTimeline timeline={makeTimeline(5, { mode: "unknown" })} />);
    expect(screen.getByTestId("run-explorer-summary")).toHaveTextContent("mode unknown");
    expect(screen.getByTestId("run-explorer-summary")).not.toHaveTextContent("direct");
    expect(screen.getByTestId("run-explorer-audit-text")).toHaveTextContent("no flags");
  });

  it("shows an empty-match notice when filters exclude everything", () => {
    render(<TurnTimeline timeline={makeTimeline(10)} />);
    fireEvent.click(screen.getByTestId("chip-errors")); // only turn 5 errors, and it is "repoint"
    fireEvent.change(screen.getByTestId("filter-reason"), { target: { value: "fallback" } });
    expect(screen.getByTestId("run-explorer-no-match")).toBeInTheDocument();
  });

  it("keeps expansion, filter and focus across a live append of 5 turns (pill, no focus steal)", () => {
    const { rerender } = render(<TurnTimeline timeline={makeTimeline(500)} />);

    fireEvent.change(screen.getByTestId("filter-model"), { target: { value: "claude-sonnet-5-5" } });
    const row150 = screen.getByTestId("turn-row-150");
    fireEvent.click(row150);
    row150.focus();
    expect(document.activeElement).toBe(row150);
    expect(row150).toHaveAttribute("aria-expanded", "true");
    const rowsBefore = screen.getAllByTestId("turn-row").length;

    // Simulate router.refresh(): the server component re-renders with 5 more turns.
    rerender(<TurnTimeline timeline={makeTimeline(505)} />);

    const after = screen.getByTestId("turn-row-150");
    expect(after).toBe(row150); // same DOM node: not remounted
    expect(document.activeElement).toBe(row150); // focus kept
    expect(after).toHaveAttribute("aria-expanded", "true"); // expansion kept
    expect(screen.getByTestId("filter-model")).toHaveValue("claude-sonnet-5-5"); // filter kept
    expect(screen.getAllByTestId("turn-row").length).toBe(rowsBefore); // list did not shift
    expect(screen.getByTestId("new-turns-pill")).toHaveTextContent("5 new turns");

    // User opts in: the new turns appear, state still intact.
    fireEvent.click(screen.getByTestId("new-turns-pill"));
    expect(screen.queryByTestId("new-turns-pill")).toBeNull();
    expect(screen.getByTestId("turn-row-150")).toBe(row150);
    expect(screen.getByTestId("turn-row-150")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("turn-count")).toHaveTextContent(/of 505 turns/);
  });

  it("has 0 axe WCAG A/AA violations (list, expanded row, degraded notices)", async () => {
    const t = makeTimeline(60, { logsExporter: "off", unregisteredModels: ["mystery-9"] });
    const { container } = render(<TurnTimeline timeline={t} />);
    fireEvent.click(screen.getByTestId("turn-row-2"));
    const results = await axe.run(container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      // jsdom has no layout/paint, so colour contrast cannot be computed; the
      // palette is held to zinc-500+ on the dark surface by construction.
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  it("has 0 axe violations in the first-run state", async () => {
    const { container } = render(<TurnTimeline timeline={makeTimeline(0)} />);
    const results = await axe.run(container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });
});

describe("TurnTimeline: red team Phase 5 regressions", () => {
  const usd = (label: "list_price_estimate_not_billed" | "estimate") => ({ kind: "usd" as const, usd: 3, label });

  it("header sentence branches on total kind and label", () => {
    const sentence = (total: RunTimeline["total"], extra: Partial<RunTimeline> = {}) => {
      const { unmount } = render(<TurnTimeline timeline={makeTimeline(3, { total, ...extra })} />);
      const text = screen.getByTestId("run-explorer-summary").textContent ?? "";
      unmount();
      return text;
    };
    expect(sentence({ kind: "local0" })).toContain("$0.00 · local models, no API cost");
    expect(sentence({ kind: "local0" })).not.toContain("unavailable");
    expect(sentence(usd("list_price_estimate_not_billed"))).toContain("list-price estimate, not billed");
    const est = sentence(usd("estimate"));
    expect(est).toContain("estimate (mixed/partial pricing)");
    expect(est).not.toContain("not billed");
    expect(sentence({ kind: "unknown", reason: "unregistered_model" })).toContain(
      "price unknown (unregistered model)",
    );
    expect(sentence({ kind: "na", reason: "no_turns" })).toContain("n/a: no turns");
    expect(sentence(usd("list_price_estimate_not_billed"), { totalPartial: true })).toContain(
      "partial: some turns unpriced",
    );
  });

  it("surfaces mislabelledModels and an eval-arm mislabel warning with tag and armSpec", () => {
    const t = makeTimeline(4, {
      mode: "eval_arm",
      evalArm: { tag: "arm-b", armSpec: "fireworks/kimi", mainLoopOnClaude: true },
    });
    t.quality.audit.mislabelledModels = 2;
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("run-explorer-eval-arm")).toHaveTextContent("arm-b");
    expect(screen.getByTestId("eval-arm-mislabel-warning")).toHaveTextContent(
      "main loop ran on Claude — arm label fireworks/kimi is not what answered",
    );
    expect(screen.getByTestId("notice-audit")).toHaveTextContent("2 turns whose model or mode label does not match");
  });

  it("no mislabel warning when the main loop did not run on Claude", () => {
    render(
      <TurnTimeline
        timeline={makeTimeline(4, { evalArm: { tag: "a", armSpec: "x", mainLoopOnClaude: false } })}
      />,
    );
    expect(screen.queryByTestId("eval-arm-mislabel-warning")).toBeNull();
  });

  it("first-run -> live: mounting with 0 turns then 5 arriving shows all 5 and no pill", () => {
    const { rerender } = render(<TurnTimeline timeline={makeTimeline(0)} />);
    expect(screen.getByTestId("run-explorer-first-run")).toBeInTheDocument();
    rerender(<TurnTimeline timeline={makeTimeline(5)} />);
    expect(screen.getAllByTestId("turn-row").length).toBe(5);
    expect(screen.queryByTestId("new-turns-pill")).toBeNull();
    expect(screen.queryByTestId("run-explorer-no-match")).toBeNull();
  });

  it("an unknown ?model= shows a visible chip with 0 matches, a select option, and clears in one action", () => {
    window.history.replaceState(null, "", "/sessions/s1?model=nonexistent");
    render(<TurnTimeline timeline={makeTimeline(10)} />);
    const chip = screen.getByTestId("active-filter-model");
    expect(chip).toHaveTextContent("model: nonexistent (0 matches)");
    expect(screen.getByTestId("filter-model")).toHaveValue("nonexistent");
    fireEvent.click(chip);
    expect(screen.queryByTestId("active-filter-model")).toBeNull();
    expect(screen.getAllByTestId("turn-row").length).toBe(10);
    expect(window.location.search).not.toContain("model=");
  });

  it("every active filter has a visible clearable chip", () => {
    render(<TurnTimeline timeline={makeTimeline(20)} />);
    fireEvent.click(screen.getByTestId("chip-errors"));
    fireEvent.change(screen.getByTestId("filter-reason"), { target: { value: "repoint" } });
    expect(screen.getByTestId("active-filter-errors")).toBeInTheDocument();
    expect(screen.getByTestId("active-filter-reason")).toHaveTextContent("routing: re-pointed");
    fireEvent.click(screen.getByTestId("active-filter-reason"));
    expect(screen.queryByTestId("active-filter-reason")).toBeNull();
  });

  it("?open= accepts digits only", () => {
    window.history.replaceState(null, "", "/sessions/s1?open=1abc,2,-3,4.5,0x7,");
    render(<TurnTimeline timeline={makeTimeline(10)} />);
    expect(screen.getByTestId("turn-row-2")).toHaveAttribute("aria-expanded", "true");
    for (const i of [1, 3, 4, 7]) expect(screen.getByTestId(`turn-row-${i}`)).toHaveAttribute("aria-expanded", "false");
  });

  it("truncated model ids carry a title with the full id", () => {
    render(<TurnTimeline timeline={makeTimeline(3)} />);
    expect(within(screen.getByTestId("turn-row-0")).getByTitle("claude-sonnet-5-5")).toBeInTheDocument();
  });

  it("sr-only segments are separated (no run-on text)", () => {
    render(<TurnTimeline timeline={makeTimeline(3, { logsExporter: "on" })} />);
    const name = screen.getByTestId("turn-row-1").textContent ?? "";
    expect(name).toMatch(/\. Routing: /);
    expect(name).toMatch(/\. Cost: /);
    expect(name).toMatch(/\. Status: /);
  });

  it("header notes held-back turns while the pill is showing", () => {
    const { rerender } = render(<TurnTimeline timeline={makeTimeline(10)} />);
    expect(screen.queryByTestId("run-explorer-pending-note")).toBeNull();
    rerender(<TurnTimeline timeline={makeTimeline(13)} />);
    expect(screen.getByTestId("run-explorer-pending-note")).toHaveTextContent("includes 3 new turns not shown");
    fireEvent.click(screen.getByTestId("new-turns-pill"));
    expect(screen.queryByTestId("run-explorer-pending-note")).toBeNull();
  });
});

describe("TurnTimeline: errors chip honesty and pluralization", () => {
  const noSource = (over: Partial<RunTimeline> = {}) => {
    const t = makeTimeline(5, {
      logsExporter: "off",
      errorDataPresent: false,
      attribution: { matchedExact: 0, matchedWindow: 0, unattributed: 5, noProxyLog: 0, notes: [] },
      ...over,
    });
    t.turns = t.turns.map((x) => ({ ...x, error: null }));
    return t;
  };

  it("never shows '0 errors' without an error source", () => {
    const t = noSource();
    t.quality.audit.apiErrorLines = 1;
    render(<TurnTimeline timeline={t} />);
    expect(screen.queryByTestId("chip-errors")).toBeNull();
    expect(screen.getByTestId("chip-errors-unchecked")).toHaveTextContent(
      "errors: not checked (1 API error line in transcript)",
    );
    expect(screen.queryByText(/0 errors/)).toBeNull();
  });

  it("shows '0 errors' when error data exists and is clean (errorDataPresent)", () => {
    const t = makeTimeline(5, { errorDataPresent: true });
    t.turns = t.turns.map((x) => ({ ...x, error: null }));
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("chip-errors")).toHaveTextContent("0 errors");
  });

  it("logs exporter on or proxy matches alone do NOT make '0 errors' honest; only errorDataPresent does", () => {
    const t = noSource({ logsExporter: "on", attribution: { matchedExact: 2, matchedWindow: 0, unattributed: 0, noProxyLog: 0, notes: [] } });
    render(<TurnTimeline timeline={t} />);
    expect(screen.queryByTestId("chip-errors")).toBeNull();
    expect(screen.getByTestId("chip-errors-unchecked")).toBeInTheDocument();
  });

  it("a turn that carries an error is itself an error source", () => {
    const t = noSource();
    t.turns[1] = { ...t.turns[1]!, error: { type: "http_529", cause: "overloaded", nextStep: "retry", source: "otel" } };
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("chip-errors")).toHaveTextContent("1 error");
  });

  const failed = (type: string, over: Partial<RunTimeline["unmatchedErrors"][number]> = {}) => ({
    ts: "2026-11-01T10:00:00Z", type, cause: `cause of ${type}`, nextStep: `next step for ${type}`,
    source: "otel" as const, model: "claude-sonnet-5-5", statusCode: 529, requestId: null, attempts: 3, ...over,
  });

  it("lists failed requests with no turn above the timeline, with cause and next step", () => {
    const t = makeTimeline(3, { unmatchedErrors: [failed("http_529"), failed("retries_exhausted", { statusCode: null })] });
    render(<TurnTimeline timeline={t} />);
    const box = screen.getByTestId("failed-requests");
    expect(box).toHaveTextContent("Failed requests (no turn): 2");
    expect(screen.getAllByTestId("failed-request")).toHaveLength(2);
    expect(box).toHaveTextContent("Cause: cause of http_529");
    expect(box).toHaveTextContent("Next step: next step for retries_exhausted");
    expect(box).toHaveTextContent("http_529 (HTTP 529)");
    expect(box).toHaveTextContent("3 attempts");
    expect(box.compareDocumentPosition(screen.getByTestId("turn-timeline-viewport")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("failed requests count in the errors chip, keep showing under the errors filter, and hide under model/routing filters", () => {
    const t = makeTimeline(10, { unmatchedErrors: [failed("http_529")] });
    render(<TurnTimeline timeline={t} />);
    // turn 5 carries an error; plus one failed request
    expect(screen.getByTestId("chip-errors")).toHaveTextContent("2 errors");
    fireEvent.click(screen.getByTestId("chip-errors"));
    expect(screen.getByTestId("failed-requests")).toBeInTheDocument();
    expect(screen.getAllByTestId("turn-row")).toHaveLength(1);
    fireEvent.change(screen.getByTestId("filter-reason"), { target: { value: "repoint" } });
    expect(screen.queryByTestId("failed-requests")).toBeNull();
  });

  it("failed requests alone make '1 error' honest even with no turn errors, and show in first-run", () => {
    const t = makeTimeline(0, { errorDataPresent: false, unmatchedErrors: [failed("http_401")] });
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("run-explorer-first-run")).toBeInTheDocument();
    expect(screen.getByTestId("failed-request")).toHaveTextContent("Cause: cause of http_401");
  });

  it("pluralizes audit counts: singular for 1, plural otherwise", () => {
    const t = makeTimeline(5);
    t.quality.audit.apiErrorLines = 1;
    t.quality.audit.unrecognizedLines = 1;
    t.quality.audit.missingTurns = 1;
    t.quality.audit.mislabelledModels = 1;
    const { unmount } = render(<TurnTimeline timeline={t} />);
    const one = screen.getByTestId("notice-audit").textContent ?? "";
    expect(one).toContain("1 API error line in the transcript");
    expect(one).toContain("1 unrecognized transcript line");
    expect(one).toContain("1 missing turn");
    expect(one).toContain("1 turn whose model or mode label");
    expect(one).not.toMatch(/1 [a-z ]*lines\b|1 missing turns|1 turns/);
    unmount();
    t.quality.audit.apiErrorLines = 4;
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("notice-audit")).toHaveTextContent("4 API error lines in the transcript");
  });
});

describe("TurnTimeline: F2/F3 integration", () => {
  it("renders the quality strip and chart under the header, and the detail panel inside the expanded row", () => {
    render(<TurnTimeline timeline={makeTimeline(8)} />);
    expect(screen.getByTestId("quality-strip")).toBeInTheDocument();
    expect(screen.getByTestId("cost-split-chart")).toBeInTheDocument();
    const header = screen.getByTestId("run-explorer-header");
    const strip = screen.getByTestId("quality-strip");
    expect(header.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId("turn-row-2"));
    const panel = screen.getByTestId("turn-detail-mount");
    expect(within(panel).getByTestId("routing-reason-card")).toBeInTheDocument();
    expect(within(screen.getByTestId("turn-row-2").closest("li") as HTMLElement).getByTestId("cost-table")).toBeInTheDocument();
  });

  it("the chart follows the active filters", () => {
    render(<TurnTimeline timeline={makeTimeline(20)} />);
    expect(document.querySelectorAll('[data-testid="chart-per-turn"] g[data-turn]').length).toBe(20);
    fireEvent.change(screen.getByTestId("filter-reason"), { target: { value: "repoint" } });
    expect(document.querySelectorAll('[data-testid="chart-per-turn"] g[data-turn]').length).toBe(4);
  });
});

describe("TurnTimeline: latency states in the row", () => {
  it("measured ms, 'n/a: no match' and 'n/a: logs exporter off' are all distinct", () => {
    const t = makeTimeline(3);
    t.turns[0] = { ...t.turns[0]!, latency: { kind: "ms", ms: 1500, ttftMs: 100 } };
    t.turns[1] = { ...t.turns[1]!, latency: { kind: "na", reason: "no_match" } };
    t.turns[2] = { ...t.turns[2]!, latency: { kind: "na", reason: "logs_exporter_off" } };
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("turn-row-0")).toHaveTextContent("1.5s");
    expect(screen.getByTestId("turn-row-1")).toHaveTextContent("n/a: no match");
    expect(screen.getByTestId("turn-row-2")).toHaveTextContent("n/a: logs exporter off");
  });
});

describe("TurnTimeline: attribution notes and notices", () => {
  it("prints attribution notes next to the attribution text", () => {
    const t = makeTimeline(3);
    t.attribution.notes = ["proxy log truncated to last 64 MB"];
    render(<TurnTimeline timeline={t} />);
    expect(screen.getByTestId("run-explorer-attribution")).toHaveTextContent("proxy log truncated to last 64 MB");
  });

  it("shows stored-facts notices under the header", () => {
    render(<TurnTimeline timeline={makeTimeline(3, { notices: ["transcript no longer on disk; showing stored facts"] })} />);
    expect(screen.getByTestId("timeline-notices")).toHaveTextContent("showing stored facts");
  });

  it("shows notices in the first-run state too", () => {
    render(<TurnTimeline timeline={makeTimeline(0, { notices: ["transcript no longer on disk; showing stored facts"] })} />);
    expect(screen.getByTestId("timeline-notices")).toBeInTheDocument();
  });
});
