/**
 * turn-detail.test.tsx — inline detail panel (F2): section order, cost table
 * (5m/1h or "split not recorded"), focusable cache-formula tooltip,
 * RoutingReasonCard (linked sources, ONE muted gap card, flags, match kind),
 * verbatim trace line + copy, error section, quality strip, axe.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import axe from "axe-core";
import type { RunTimeline, TurnRow } from "@arth/engine";
import { makeTurn, makeTimeline } from "./fixtures";
import { TurnDetail, TraceLine } from "../turn-detail";
import { QualityStrip } from "../quality-strip";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TRACE = "🔀 Routing: fireworks → kimi-k2 (repoint)   Why: \"quoted\" <b>& verbatim</b>";

function panel(over: Partial<TurnRow> = {}, gaps: RunTimeline["gaps"] = {}, errorSourceKnown = true) {
  const turn: TurnRow = { ...makeTurn(3), ...over };
  return render(<TurnDetail id="p" turn={turn} gaps={gaps} rateVersion="2026-11-29.2" errorSourceKnown={errorSourceKnown} />);
}

describe("TurnDetail", () => {
  it("renders sections in order: WHY, WHAT, HOW MUCH, WHEN, error", () => {
    panel();
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(["Why this model", "What was sent", "How much", "When", "Error"]);
  });

  it("cost table shows the 5m/1h split when recorded", () => {
    panel({ tokens: { input: 10, cacheRead: 900, cacheCreation: 100, cacheWrite5m: 60, cacheWrite1h: 40, output: 5 } });
    expect(screen.getByTestId("cost-cache-write-split")).toHaveTextContent("5m: 60 tok · 1h: 40 tok");
    expect(screen.getByTestId("cache-split")).toHaveTextContent("60 / 40");
  });

  it("says 'split not recorded' (never 0) when 5m/1h are NULL", () => {
    panel(); // fixture has both null
    expect(screen.getByTestId("cost-cache-write-split")).toHaveTextContent("split not recorded");
    expect(screen.getByTestId("cache-split")).toHaveTextContent("split not recorded");
    expect(screen.getByTestId("cost-cache-write-split").textContent).not.toMatch(/\b0\b/);
  });

  it("renders unpriced components as n/a / price unknown, never $0", () => {
    panel({
      cost: { kind: "unknown", reason: "unregistered_model" },
      costSplit: {
        uncached: { kind: "unknown", reason: "unregistered_model" },
        cacheRead: { kind: "na", reason: "cache_read_missing" },
        cacheWrite: { kind: "na", reason: "inconsistent_cache_split" },
        output: { kind: "unknown", reason: "unregistered_model" },
      },
    });
    const table = screen.getByTestId("cost-table");
    expect(table).toHaveTextContent("n/a: cache read missing");
    expect(table).toHaveTextContent("n/a: inconsistent cache split");
    expect(table).toHaveTextContent("price unknown");
    expect(table.textContent).not.toContain("$");
  });

  it("cache formula tooltip is keyboard focusable and shows the worked formula", () => {
    panel({ tokens: { input: 50, cacheRead: 900, cacheCreation: 50, cacheWrite5m: null, cacheWrite1h: null, output: 1 }, cacheHitPct: 90 });
    const trigger = screen.getByTestId("cache-formula-trigger");
    expect(trigger.tagName).toBe("BUTTON");
    const tip = screen.getByTestId("cache-formula");
    expect(trigger).toHaveAttribute("aria-describedby", tip.id);
    expect(tip).toHaveAttribute("role", "tooltip");
    expect(tip).toHaveAttribute("data-open", "false");
    trigger.focus();
    fireEvent.focus(trigger);
    expect(tip).toHaveAttribute("data-open", "true");
    expect(screen.getByTestId("cache-formula-visible").textContent).toBe(
      "cache hit = cache read / (input + cache read + cache creation) = 900 / 1,000 = 90.0%",
    );
    expect(screen.getByTestId("cache-formula-visible").textContent).not.toContain("÷");
    expect(screen.getByTestId("cache-formula-spoken").textContent).toContain("900 divided by 1,000");
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(tip).toHaveAttribute("data-open", "false");
  });

  it("cache formula explains an undefined hit rate when the denominator is 0", () => {
    panel({ tokens: { input: 0, cacheRead: 0, cacheCreation: 0, cacheWrite5m: null, cacheWrite1h: null, output: 1 }, cacheHitPct: null });
    expect(screen.getByTestId("cache-formula")).toHaveTextContent("denominator is 0");
    expect(screen.getByTestId("cache-formula-trigger")).toHaveTextContent("n/a");
  });

  it("RoutingReasonCard: flags, match kind, linked sources and ONE muted gap card", () => {
    panel(
      {
        routing: {
          reason: "repoint",
          answered: "kimi-k2",
          requested: "claude-sonnet-5-5",
          flags: ["guard=main_loop_repoint:x", "answered_mismatch:claude-haiku-5-5"],
          traceLine: TRACE,
          match: "window",
        },
      },
      { router: "not_yet_linked", decisions: "not_yet_linked", memory: "not_yet_linked", nexus: "not_yet_linked" },
    );
    const card = screen.getByTestId("routing-reason-card");
    expect(card).toHaveTextContent("re-pointed");
    expect(card).toHaveTextContent("kimi-k2");
    expect(card).toHaveTextContent("claude-sonnet-5-5");
    expect(screen.getByTestId("routing-flags")).toHaveTextContent("guard=main_loop_repoint:x");
    expect(screen.getByTestId("routing-flags")).toHaveTextContent("the proxy log says claude-haiku-5-5 answered");
    expect(screen.getByTestId("routing-match")).toHaveTextContent("matched by time window");
    expect(screen.getByTestId("routing-linked-sources")).toHaveTextContent("Proxy log: linked");
    const gaps = screen.getAllByTestId("routing-gap-card");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toHaveTextContent("Not yet linked: Router, Arth Decisions, Memory, Nexus");
  });

  it("exact match, no match, and no gap card when nothing is unlinked", () => {
    panel({ routing: { ...makeTurn(3).routing, match: "exact" } });
    expect(screen.getByTestId("routing-match")).toHaveTextContent("request id (exact)");
    expect(screen.queryByTestId("routing-gap-card")).toBeNull();
    cleanup();
    panel({ routing: { ...makeTurn(3).routing, match: null, flags: [] } });
    expect(screen.getByTestId("routing-match")).toHaveTextContent("no proxy log entry matched");
    expect(screen.getByTestId("routing-flags")).toHaveTextContent("none");
    expect(screen.getByTestId("routing-linked-sources")).toHaveTextContent("Proxy log: not linked");
  });

  it("shows the trace line verbatim under its label and copies it exactly", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    panel({ routing: { ...makeTurn(3).routing, traceLine: TRACE } });
    expect(screen.getByText("trace line (as written by the assistant)")).toBeInTheDocument();
    expect(screen.getByTestId("trace-line").textContent).toBe(TRACE); // verbatim, markup not interpreted
    fireEvent.click(screen.getByTestId("trace-line-copy"));
    await waitFor(() => expect(screen.getByTestId("trace-line-copy-status")).toHaveTextContent("Copied"));
    expect(writeText).toHaveBeenCalledWith(TRACE);
  });

  it("reports a failed copy and a missing trace line honestly", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    panel({ routing: { ...makeTurn(3).routing, traceLine: TRACE } });
    fireEvent.click(screen.getByTestId("trace-line-copy"));
    await waitFor(() => expect(screen.getByTestId("trace-line-copy-status")).toHaveTextContent("Copy failed"));
    cleanup();
    panel({ routing: { ...makeTurn(3).routing, traceLine: null } });
    expect(screen.getByTestId("trace-line-missing")).toBeInTheDocument();
    expect(screen.queryByTestId("trace-line-copy")).toBeNull();
  });

  it("error section: cause + next step, or an honest empty/unchecked state", () => {
    panel({ error: { type: "overloaded", cause: "HTTP 529 from upstream", nextStep: "Retry in a minute", source: "proxy" } });
    expect(screen.getByTestId("detail-error")).toHaveTextContent("HTTP 529 from upstream");
    expect(screen.getByTestId("detail-error")).toHaveTextContent("Retry in a minute");
    expect(screen.getByTestId("detail-error")).toHaveTextContent("proxy");
    cleanup();
    panel({ error: null }, {}, true);
    expect(screen.getByTestId("detail-error")).toHaveTextContent("No error recorded for this turn");
    cleanup();
    panel({ error: null }, {}, false);
    expect(screen.getByTestId("detail-error")).toHaveTextContent("Error data not collected");
  });

  it("WHEN section renders latency ms with TTFT, and n/a states", () => {
    panel({ latency: { kind: "ms", ms: 1234, ttftMs: 200 } });
    expect(screen.getByTestId("detail-latency")).toHaveTextContent("1234ms · time to first token 200ms");
    cleanup();
    panel({ latency: { kind: "ms", ms: 90, ttftMs: null } });
    expect(screen.getByTestId("detail-latency")).toHaveTextContent("time to first token not recorded");
    cleanup();
    panel({ latency: { kind: "na", reason: "no_match" } });
    expect(screen.getByTestId("detail-latency")).toHaveTextContent("n/a: no match");
  });

  it("has 0 axe WCAG A/AA violations with every section populated, two panels at once", async () => {
    const { container } = render(
      <div>
        <TurnDetail id="a" turn={{ ...makeTurn(3), routing: { ...makeTurn(3).routing, traceLine: TRACE, flags: ["x"], match: "exact" } }} gaps={{ router: "not_yet_linked" }} rateVersion="v" errorSourceKnown />
        <TurnDetail id="b" turn={{ ...makeTurn(5), routing: { ...makeTurn(5).routing, traceLine: TRACE } }} gaps={{}} rateVersion="v" errorSourceKnown />
      </div>,
    );
    const results = await axe.run(container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });
});

describe("nullable cache tokens and window-no-session flag", () => {
  const nullTokens = { input: 100, cacheRead: null, cacheCreation: null, cacheWrite5m: null, cacheWrite1h: null, output: 5 };

  it("renders 'not recorded' (never 0) for null cache read/creation in tokens, cost table and formula", () => {
    panel({ tokens: nullTokens, cacheHitPct: null });
    const tokens = screen.getByTestId("token-table");
    expect(tokens).toHaveTextContent("Cache read");
    expect(screen.getAllByText("not recorded").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("cost-table").textContent).toContain("not recorded");
    expect(screen.getByTestId("cache-formula-trigger")).toHaveTextContent("n/a");
    expect(screen.getByTestId("cache-formula-visible")).toHaveTextContent("cache usage was not recorded");
    expect(screen.getByTestId("cache-formula-visible").textContent).not.toContain("denominator is 0");
    expect(screen.getByTestId("cache-formula-spoken")).toHaveTextContent("not recorded in the transcript");
  });

  it("one null field also leaves the other recorded value intact", () => {
    panel({ tokens: { ...nullTokens, cacheRead: 700 }, cacheHitPct: null });
    const row = screen.getByTestId("token-table").querySelectorAll("tbody tr");
    expect(row[1]).toHaveTextContent("700");
    expect(row[2]).toHaveTextContent("not recorded");
  });

  it("shows 'window, no session id' as a lower-confidence flag", () => {
    panel({ routing: { ...makeTurn(3).routing, match: "window", flags: ["window, no session id"] } });
    expect(screen.getByTestId("routing-flags")).toHaveTextContent("window match, no session id (lower confidence)");
    expect(screen.getByTestId("routing-match")).toHaveTextContent("less certain");
  });
});

describe("TraceLine copy status (A5)", () => {
  const stubClipboard = (impl: () => Promise<void>) =>
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(impl) }, configurable: true });
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const flush = () => advance(0);

  it("clears after ~2s, re-announces a repeat copy by changing its text, and resets when the line changes", async () => {
    vi.useFakeTimers();
    try {
      stubClipboard(() => Promise.resolve());
      const { rerender } = render(<TraceLine line="line A" />);
      const status = () => screen.getByTestId("trace-line-copy-status");
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await flush();
      expect(status()).toHaveTextContent("Copied to clipboard");
      expect(status().textContent).toBe("Copied to clipboard");

      // repeat within the window: text must CHANGE so the live region re-announces
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await flush();
      expect(status().textContent).toBe("Copied to clipboard (again)");
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await flush();
      expect(status().textContent).toBe("Copied to clipboard");

      // auto-clear after ~2s
      await advance(2100);
      expect(status().textContent).toBe("");

      // a stale status never carries over to a different line
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await flush();
      expect(status().textContent).toBe("Copied to clipboard");
      rerender(<TraceLine line="line B" />);
      expect(status().textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed copy also clears and alternates", async () => {
    vi.useFakeTimers();
    try {
      stubClipboard(() => Promise.reject(new Error("denied")));
      render(<TraceLine line="x" />);
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await advance(0);
      expect(screen.getByTestId("trace-line-copy-status").textContent).toBe("Copy failed: select the text instead");
      fireEvent.click(screen.getByTestId("trace-line-copy"));
      await advance(0);
      expect(screen.getByTestId("trace-line-copy-status").textContent).toBe("Copy failed again: select the text instead");
      await advance(2100);
      expect(screen.getByTestId("trace-line-copy-status").textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("QualityStrip", () => {
  it("shows 'not recorded' for absent outcome, tests and review, plus no audit flags", () => {
    render(<QualityStrip timeline={makeTimeline(3)} />);
    expect(screen.getByTestId("quality-outcome")).toHaveTextContent("not recorded");
    expect(screen.getByTestId("quality-tests")).toHaveTextContent("not recorded");
    expect(screen.getByTestId("quality-review")).toHaveTextContent("not recorded");
    expect(screen.getByTestId("run-explorer-audit-text")).toHaveTextContent("Data audit: no flags");
  });

  it("token totals skip null cache fields and say how many turns were not recorded (never 0)", () => {
    const t = makeTimeline(3);
    t.turns[0] = { ...t.turns[0]!, tokens: { ...t.turns[0]!.tokens, cacheRead: null, cacheCreation: null } };
    render(<QualityStrip timeline={t} />);
    const text = screen.getByTestId("quality-tokens").textContent ?? "";
    expect(text).toContain("cache read 1,800 (not recorded in 1 turn)");
    expect(text).toContain("cache write 100 (not recorded in 1 turn)");
  });

  it("renders timeline notices as a visible list", () => {
    const t = makeTimeline(3, { notices: ["transcript no longer on disk; showing stored facts"] });
    render(<QualityStrip timeline={t} />);
    expect(screen.getByTestId("timeline-notices")).toHaveTextContent("transcript no longer on disk; showing stored facts");
  });

  it("shows recorded values, in-progress token totals while live, and audit flags as text", () => {
    const t = makeTimeline(3, { live: true });
    t.quality.outcome = "merged";
    t.quality.tests = "pass 12/12";
    t.quality.reviewVerdict = "approved";
    t.quality.audit.staleRate = true;
    t.quality.audit.cacheAnomalies = 2;
    render(<QualityStrip timeline={t} />);
    expect(screen.getByTestId("quality-outcome")).toHaveTextContent("merged");
    expect(screen.getByTestId("quality-tests")).toHaveTextContent("pass 12/12");
    expect(screen.getByTestId("quality-review")).toHaveTextContent("approved");
    const tokens = screen.getByTestId("quality-tokens");
    expect(tokens).toHaveTextContent("Tokens so far");
    // fixture: input 100+101+102, cacheRead 900x3, cacheCreation 50x3, output 40x3
    expect(tokens).toHaveTextContent("in 303 · cache read 2,700 · cache write 150 · out 120");
    expect(screen.getByTestId("run-explorer-audit-text")).toHaveTextContent("rate table is stale");
    expect(screen.getByTestId("run-explorer-audit-text")).toHaveTextContent("2 turns with cache usage anomalies");
  });
});
