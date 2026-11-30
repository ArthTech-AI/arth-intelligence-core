/**
 * cost-split-chart.test.tsx — F3: chart values equal table values, a non-colour
 * indicator exists for every series, n/a components are never drawn as 0, the
 * charts are role=img with full aria-labels, and axe is clean.
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import axe from "axe-core";
import type { TurnRow } from "@arth/engine";
import { makeTurn } from "./fixtures";
import { CostSplitChart, aggregate } from "../cost-split-chart";

afterEach(cleanup);

const usd = (v: number) => ({ kind: "usd" as const, usd: v, label: "list_price_estimate_not_billed" as const });

function turn(i: number, model: string, split: [number, number, number, number]): TurnRow {
  const t = makeTurn(i);
  return {
    ...t,
    model,
    cost: usd(split[0] + split[1] + split[2] + split[3]),
    costSplit: { uncached: usd(split[0]), cacheRead: usd(split[1]), cacheWrite: usd(split[2]), output: usd(split[3]) },
  };
}

const TURNS: TurnRow[] = [
  turn(0, "model-a", [0.01, 0.02, 0.03, 0.04]),
  turn(1, "model-b", [0.001, 0.002, 0.003, 0.004]),
  turn(2, "model-a", [0.5, 0.25, 0.125, 0.0625]),
];

describe("CostSplitChart", () => {
  it("per-turn chart values equal the per-turn table values", () => {
    render(<CostSplitChart turns={TURNS} allTurns={TURNS} />);
    const chart = screen.getByTestId("chart-per-turn");
    for (const t of TURNS) {
      for (const key of ["uncached", "cacheRead", "cacheWrite", "output"] as const) {
        const rect = chart.querySelector(`g[data-turn="${t.index}"] rect[data-series="${key}"]`);
        const cell = screen
          .getByTestId("table-per-turn")
          .querySelector(`tr[data-turn="${t.index}"] td[data-series="${key}"]`);
        const expected = (t.costSplit[key] as { usd: number }).usd;
        expect(Number(rect?.getAttribute("data-usd"))).toBe(expected);
        expect(Number(cell?.getAttribute("data-usd"))).toBe(expected);
      }
    }
  });

  it("session-by-model chart values equal the by-model table and the aggregate", () => {
    render(<CostSplitChart turns={TURNS} allTurns={TURNS} />);
    const agg = aggregate(TURNS.filter((t) => t.model === "model-a"));
    const chart = screen.getByTestId("chart-by-model");
    const table = screen.getByTestId("table-by-model");
    for (const key of ["uncached", "cacheRead", "cacheWrite", "output"] as const) {
      const rect = chart.querySelector(`g[data-model="model-a"] rect[data-series="${key}"]`);
      const cell = table.querySelector(`tr[data-model="model-a"] td[data-series="${key}"]`);
      expect(Number(rect?.getAttribute("data-usd"))).toBeCloseTo(agg.usd[key], 10);
      expect(Number(cell?.getAttribute("data-usd"))).toBeCloseTo(agg.usd[key], 10);
    }
    expect(agg.usd.uncached).toBeCloseTo(0.51, 10);
  });

  it("is not colour-only: each series has a distinct fill pattern and the legend names it", () => {
    render(<CostSplitChart turns={TURNS} allTurns={TURNS} />);
    const legend = screen.getByTestId("split-legend");
    for (const p of ["solid", "diagonal", "dots", "cross"]) expect(legend.textContent).toContain(p === "diagonal" ? "diag" : p);
    const patterns = screen.getByTestId("chart-per-turn").querySelectorAll("pattern");
    expect(patterns).toHaveLength(4);
    const shapes = [...patterns].map((p) => p.innerHTML.replace(/fill="#[0-9a-f]+"/g, "").replace(/stroke="#[0-9a-f]+"/g, "").replace(/ /g, ""));
    // pattern geometry differs per series (solid has no ink shape; the others differ from each other)
    expect(new Set(shapes).size).toBe(4);
    const fills = screen.getByTestId("chart-per-turn").querySelectorAll("rect[data-series]");
    for (const r of fills) expect(r.getAttribute("fill")).toMatch(/^url\(#.+-(uncached|cacheRead|cacheWrite|output)\)$/);
  });

  it("both charts are role=img; the per-turn label is a short summary and numbers live in titles and the table", () => {
    render(<CostSplitChart turns={TURNS} allTurns={TURNS} />);
    const perTurn = screen.getByTestId("chart-per-turn");
    expect(perTurn).toHaveAttribute("role", "img");
    const l1 = perTurn.getAttribute("aria-label") ?? "";
    expect(l1).toBe("Stacked list-price cost per turn, last 3 turns; highest $0.94 at turn #2; n/a in 0 turns; full values in the table below");
    expect(l1.length).toBeLessThan(160);
    expect(perTurn.querySelector('g[data-turn="0"] title')?.textContent).toBe(
      "Turn #0: uncached input $0.010, cache read $0.020, cache write $0.030, output $0.040",
    );
    const byModel = screen.getByTestId("chart-by-model");
    expect(byModel).toHaveAttribute("role", "img");
    expect(byModel.getAttribute("aria-label")).toContain("model-a: uncached input $0.51");
    // the table is reachable directly after the chart
    const details = perTurn.closest("div")!.parentElement!.querySelector("details");
    expect(details).not.toBeNull();
    expect(perTurn.closest(".overflow-x-auto")!.nextElementSibling).toBe(details);
  });

  it("never draws n/a or unknown components as 0: no rect, dashed stub, note, table says n/a", () => {
    const t = turn(5, "model-a", [0.01, 0.02, 0.03, 0.04]);
    t.costSplit.cacheWrite = { kind: "na", reason: "inconsistent_cache_split" };
    t.costSplit.output = { kind: "unknown", reason: "unregistered_model" };
    render(<CostSplitChart turns={[t]} allTurns={[t]} />);
    const g = screen.getByTestId("chart-per-turn").querySelector('g[data-turn="5"]')!;
    expect(g.querySelector('rect[data-series="cacheWrite"]')).toBeNull();
    expect(g.querySelector('rect[data-series="output"]')).toBeNull();
    expect(g.querySelector('rect[data-na="true"]')).not.toBeNull();
    expect(screen.getByTestId("chart-na-note")).toHaveTextContent("never drawn as zero");
    const row = screen.getByTestId("table-per-turn").querySelector('tr[data-turn="5"]')!;
    expect(row.querySelector('td[data-series="cacheWrite"]')).toHaveTextContent("n/a: inconsistent cache split");
    expect(row.querySelector('td[data-series="output"]')).toHaveTextContent("price unknown");
    expect(row.querySelector('td[data-series="cacheWrite"]')?.getAttribute("data-usd")).toBe("");
    expect(screen.getByTestId("chart-per-turn").getAttribute("aria-label")).toContain("n/a in 1 turn");
    expect(g.querySelector("title")?.textContent).toContain("cache write n/a: inconsistent cache split");
    expect(screen.getByTestId("table-by-model")).toHaveTextContent("n/a in 1 turn");
  });

  it("a model whose component is n/a in every turn shows 'n/a in N turn(s)', not a fabricated tiny $ value", () => {
    const t = turn(8, "model-z", [0.01, 0.02, 0.03, 0.04]);
    t.costSplit.output = { kind: "unknown", reason: "unregistered_model" };
    render(<CostSplitChart turns={[t]} allTurns={[t]} />);
    const cell = screen.getByTestId("table-by-model").querySelector('tr[data-model="model-z"] td[data-series="output"]')!;
    expect(cell.textContent).toBe("n/a in 1 turn");
    expect(cell.getAttribute("data-usd")).toBe("");
    expect(screen.getByTestId("chart-by-model").querySelector('g[data-model="model-z"] rect[data-series="output"]')).toBeNull();
  });

  it("local0 is a labelled zero everywhere: per-turn table, by-model table, total label and aria-labels agree", () => {
    const t = { ...makeTurn(7), model: "local-x", cost: { kind: "local0" as const }, costSplit: {
      uncached: { kind: "local0" as const }, cacheRead: { kind: "local0" as const },
      cacheWrite: { kind: "local0" as const }, output: { kind: "local0" as const } } };
    render(<CostSplitChart turns={[t]} allTurns={[t]} />);
    expect(screen.getByTestId("table-per-turn")).toHaveTextContent("$0.00 (local)");
    const cell = screen.getByTestId("table-by-model").querySelector('tr[data-model="local-x"] td[data-series="uncached"]')!;
    expect(cell.textContent).toBe("$0.00 (local)");
    expect(screen.getByTestId("table-by-model").textContent).not.toContain("<$0.0001");
    expect(screen.getByTestId("model-total-local-x")).toHaveTextContent("$0.00 (local)");
    expect(screen.getByTestId("chart-by-model").getAttribute("aria-label")).toContain("uncached input $0.00 (local)");
    expect(screen.getByTestId("chart-per-turn").querySelector("title")?.textContent).toContain("uncached input $0.00 (local)");
    expect(screen.getByTestId("chart-per-turn").getAttribute("aria-label")).toContain("no priced cost above $0");
    expect(screen.getByTestId("chart-per-turn").querySelector('rect[data-na="true"]')).toBeNull();
  });

  it("usd exactly 0 renders $0.00 (not <$0.0001, not local)", () => {
    const t = turn(9, "model-q", [0, 0.02, 0, 0]);
    render(<CostSplitChart turns={[t]} allTurns={[t]} />);
    const cell = screen.getByTestId("table-by-model").querySelector('tr[data-model="model-q"] td[data-series="uncached"]')!;
    expect(cell.textContent).toBe("$0.00");
  });

  it("tiny priced values stay visible: >0 gets at least 2px, linear scale otherwise, value label at the bar end", () => {
    const big = turn(0, "model-a", [50, 0, 0, 0]);
    const tiny = turn(1, "model-a", [0, 0.0008, 0, 0]);
    render(<CostSplitChart turns={[big, tiny]} allTurns={[big, tiny]} />);
    const perTurn = screen.getByTestId("chart-per-turn");
    const tinyRect = perTurn.querySelector('g[data-turn="1"] rect[data-series="cacheRead"]')!;
    expect(Number(tinyRect.getAttribute("height"))).toBeGreaterThanOrEqual(2);
    // a zero component draws nothing; the big bar stays proportional (linear scale kept)
    expect(Number(perTurn.querySelector('g[data-turn="1"] rect[data-series="uncached"]')!.getAttribute("height"))).toBe(0);
    expect(Number(perTurn.querySelector('g[data-turn="0"] rect[data-series="uncached"]')!.getAttribute("height"))).toBeGreaterThan(100);

    const small = turn(2, "model-small", [0, 0.0008, 0, 0]);
    render(<CostSplitChart turns={[big, small]} allTurns={[big, small]} />);
    const rect = screen.getAllByTestId("chart-by-model")[1]!.querySelector('g[data-model="model-small"] rect[data-series="cacheRead"]')!;
    expect(Number(rect.getAttribute("width"))).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByTestId("model-total-model-small")[0]).toHaveTextContent("$0.0008");
    expect(screen.getAllByTestId("model-total-model-a")[0]).toHaveTextContent("$50.00");
  });

  it("caps per-turn bars at 60 and says so", () => {
    const many = Array.from({ length: 80 }, (_, i) => turn(i, "model-a", [0.01, 0.01, 0.01, 0.01]));
    render(<CostSplitChart turns={many} allTurns={many} />);
    expect(screen.getByTestId("chart-per-turn").querySelectorAll("g[data-turn]")).toHaveLength(60);
    expect(screen.getByTestId("cost-split-chart")).toHaveTextContent("last 60 of 80 turns");
  });

  it("renders nothing for an empty turn list", () => {
    const { container } = render(<CostSplitChart turns={[]} allTurns={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("has 0 axe WCAG A/AA violations", async () => {
    const t = turn(5, "model-a", [0.01, 0.02, 0.03, 0.04]);
    t.costSplit.output = { kind: "unknown", reason: "unregistered_model" };
    const { container } = render(<CostSplitChart turns={[...TURNS, t]} allTurns={[...TURNS, t]} />);
    const results = await axe.run(container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });
});
