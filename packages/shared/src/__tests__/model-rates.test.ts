import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RATE_CARD,
  RATE_CARD_DATE,
  RATE_CARD_VERSION,
  lookupRate,
  priceRequest,
  priceTurn,
  providerOf,
  sumCostValues,
  type CostValue,
  type RequestUsage,
  type TurnTokens,
} from "../model-rates.js";

const here = dirname(fileURLToPath(import.meta.url));

const base: TurnTokens = {
  input: 1000,
  cacheRead: 2000,
  cacheCreation: 3000,
  cacheWrite5m: 1000,
  cacheWrite1h: 2000,
  output: 500,
};

function usd(v: CostValue): number {
  if (v.kind !== "usd") throw new Error(`expected usd, got ${v.kind}`);
  return v.usd;
}

describe("RATE_CARD metadata", () => {
  it("has a version and ISO date", () => {
    expect(RATE_CARD_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
    expect(RATE_CARD_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("every entry carries a source and an asOf date", () => {
    for (const [id, e] of Object.entries(RATE_CARD)) {
      expect(e.source.length, id).toBeGreaterThan(10);
      expect(e.asOf, id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("does not register ids whose price cannot be cited; no suffix is stripped or guessed", () => {
    expect(lookupRate("claude-opus-4-5-20990101")).toBeNull(); // not a listed snapshot
    expect(lookupRate("claude-sonnet-4-7")).toBeNull(); // no such model on the pricing page
    expect(lookupRate("claude-mythos-preview")).toBeNull(); // listed id, but no price on the pricing page
    expect(lookupRate("claude-3-5-sonnet-20241022")).toBeNull(); // retired, not on the pricing page
    expect(lookupRate("claude-opus-9")).toBeNull();
    expect(lookupRate("opus")).toBeNull(); // a tier word is not a model id
  });

  it("registers the dated snapshot ids the official model status table lists, citing it", () => {
    for (const id of [
      "claude-opus-4-5-20251101",
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5-20251001",
      "claude-opus-4-1-20250805",
      "claude-opus-4-20250514",
      "claude-sonnet-4-20250514",
    ]) {
      const e = lookupRate(id);
      expect(e, id).not.toBeNull();
      expect(e!.source, id).toContain("https://platform.claude.com/docs/en/about-claude/model-deprecations");
      expect(e!.source, id).toContain("https://platform.claude.com/docs/en/about-claude/pricing");
    }
  });

  it("does not resolve prototype keys", () => {
    expect(lookupRate("constructor")).toBeNull();
    expect(lookupRate("__proto__")).toBeNull();
  });
});

describe("priceTurn: Anthropic", () => {
  it("prices with the 5m/1h split (hand-computed)", () => {
    const r = priceTurn("claude-opus-4-7", base);
    expect(r.provider).toBe("anthropic");
    expect(usd(r.costSplit.uncached)).toBeCloseTo(0.005, 10);
    expect(usd(r.costSplit.cacheRead)).toBeCloseTo(0.001, 10);
    expect(usd(r.costSplit.cacheWrite)).toBeCloseTo(0.02625, 10);
    expect(usd(r.costSplit.output)).toBeCloseTo(0.0125, 10);
    expect(usd(r.cost)).toBeCloseTo(0.04475, 10);
    expect(r.cost).toMatchObject({ kind: "usd", label: "list_price_estimate_not_billed" });
  });

  it("prices total-only cache writes at the 5m rate when the split is null", () => {
    const r = priceTurn("claude-opus-4-7", { ...base, cacheWrite5m: null, cacheWrite1h: null });
    expect(usd(r.costSplit.cacheWrite)).toBeCloseTo((3000 * 6.25) / 1e6, 10);
  });

  it("unsplit cache writes are labelled estimate on the component and the turn total", () => {
    const r = priceTurn("claude-opus-4-7", { ...base, cacheWrite5m: null, cacheWrite1h: null });
    expect(r.costSplit.cacheWrite).toMatchObject({ kind: "usd", label: "estimate" });
    expect(r.cost).toMatchObject({ kind: "usd", label: "estimate" });
    expect(r.costSplit.uncached).toMatchObject({ label: "list_price_estimate_not_billed" });
    // split present -> total stays list-price
    expect(priceTurn("claude-opus-4-7", base).cost).toMatchObject({ label: "list_price_estimate_not_billed" });
  });

  it("unsplit but zero cache creation is a measured zero, not an assumption", () => {
    const r = priceTurn("claude-opus-4-7", { ...base, cacheCreation: 0, cacheWrite5m: null, cacheWrite1h: null });
    expect(r.costSplit.cacheWrite).toMatchObject({ label: "list_price_estimate_not_billed" });
    expect(r.cost).toMatchObject({ label: "list_price_estimate_not_billed" });
  });

  it("source documents the unverified assumption verbatim", () => {
    const src = readFileSync(join(here, "..", "model-rates.ts"), "utf8");
    expect(src).toContain("assumption: unsplit cache writes priced at 5m TTL rate; unverified");
  });

  it("split pricing differs from total-only when 1h tokens exist", () => {
    const split = usd(priceTurn("claude-sonnet-4-6", base).costSplit.cacheWrite);
    const total = usd(
      priceTurn("claude-sonnet-4-6", { ...base, cacheWrite5m: null, cacheWrite1h: null }).costSplit
        .cacheWrite,
    );
    expect(split).toBeGreaterThan(total);
  });

  it("zero tokens is a measured $0 usd, not unknown", () => {
    const r = priceTurn("claude-haiku-4-5", {
      input: 0, cacheRead: 0, cacheCreation: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0,
    });
    expect(r.cost).toEqual({ kind: "usd", usd: 0, label: "list_price_estimate_not_billed" });
  });
});

describe("priceTurn: official table (2026-11-29)", () => {
  const t = { input: 1_000_000, cacheRead: 0, cacheCreation: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };
  const rows: [string, number, number, number, number, number][] = [
    // id, input, write5m, write1h, read, output (USD/MTok)
    ["claude-fable-5-2", 8, 10, 16, 0.2, 40],
    ["claude-mythos-5-2", 8, 10, 16, 0.2, 40],
    ["claude-fable-5-1", 10, 12.5, 20, 0.25, 50],
    ["claude-mythos-5-1", 10, 12.5, 20, 0.25, 50],
    ["claude-fable-5", 10, 12.5, 20, 1, 50],
    ["claude-mythos-5", 10, 12.5, 20, 1, 50],
    ["claude-opus-5-5", 4, 5, 8, 0.2, 20],
    ["claude-opus-5", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-8", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-7", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-6", 5, 6.25, 10, 0.5, 25],
    ["claude-opus-4-5", 5, 6.25, 10, 0.5, 25],
    ["claude-sonnet-5-5", 2, 2.5, 4, 0.1, 10],
    ["claude-sonnet-5", 2, 2.5, 4, 0.2, 10],
    ["claude-sonnet-4-6", 3, 3.75, 6, 0.3, 15],
    ["claude-sonnet-4-5", 3, 3.75, 6, 0.3, 15],
    ["claude-haiku-4-5", 1, 1.25, 2, 0.1, 5],
    // Dated snapshot ids (model status table) at their pricing-page rows.
    ["claude-opus-4-5-20251101", 5, 6.25, 10, 0.5, 25],
    ["claude-sonnet-4-5-20250929", 3, 3.75, 6, 0.3, 15],
    ["claude-haiku-4-5-20251001", 1, 1.25, 2, 0.1, 5],
    ["claude-opus-4-1-20250805", 15, 18.75, 30, 1.5, 75],
    ["claude-opus-4-20250514", 15, 18.75, 30, 1.5, 75],
    ["claude-sonnet-4-20250514", 3, 3.75, 6, 0.3, 15],
  ];
  for (const [id, inp, w5, w1, rd, out] of rows) {
    it(`${id} rates`, () => {
      expect(usd(priceTurn(id, t).cost)).toBeCloseTo(inp, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheCreation: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 0 }).cost)).toBeCloseTo(w5, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheCreation: 1e6, cacheWrite5m: 0, cacheWrite1h: 1e6 }).cost)).toBeCloseTo(w1, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheRead: 1e6 }).cost)).toBeCloseTo(rd, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, output: 1e6 }).cost)).toBeCloseTo(out, 9);
    });
  }

  it("Haiku 5.5 low tier at exactly 100,000 prompt tokens (input + cache read + cache creation)", () => {
    const r = priceTurn("claude-haiku-5-5", {
      input: 40_000, cacheRead: 30_000, cacheCreation: 30_000, cacheWrite5m: 30_000, cacheWrite1h: 0, output: 1_000_000,
    });
    // 40k*0.10 + 30k*0.01 + 30k*0.125 + 1M*0.50 per MTok
    expect(usd(r.cost)).toBeCloseTo((40_000 * 0.1 + 30_000 * 0.01 + 30_000 * 0.125 + 1_000_000 * 0.5) / 1e6, 12);
  });

  it("Haiku 5.5 high tier at 100,001 prompt tokens applies to ALL components", () => {
    const r = priceTurn("claude-haiku-5-5", {
      input: 40_001, cacheRead: 30_000, cacheCreation: 30_000, cacheWrite5m: 30_000, cacheWrite1h: 0, output: 1_000_000,
    });
    expect(usd(r.cost)).toBeCloseTo((40_001 * 0.5 + 30_000 * 0.05 + 30_000 * 0.625 + 1_000_000 * 2.5) / 1e6, 12);
    expect(usd(r.costSplit.output)).toBeCloseTo(2.5, 12);
  });

  it("fast mode: 1M in + 1M out on Opus 5.5 = $48 (published $8/$40), list-price label", () => {
    const t1m = { input: 1_000_000, cacheRead: 0, cacheCreation: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1_000_000 };
    const fast = priceTurn("claude-opus-5-5", t1m, { fast: true });
    expect(usd(fast.cost)).toBeCloseTo(48, 9);
    expect(fast.cost).toMatchObject({ kind: "usd", label: "list_price_estimate_not_billed" });
    expect(usd(priceTurn("claude-opus-5-5", t1m).cost)).toBeCloseTo(24, 9); // standard
  });

  it("fast rates for every model that publishes them (cache multipliers applied on top)", () => {
    const rows: [string, number, number, number, number, number][] = [
      ["claude-opus-5-5", 8, 10, 16, 0.4, 40],
      ["claude-fable-5-2", 16, 20, 32, 0.4, 80],
      ["claude-mythos-5-2", 16, 20, 32, 0.4, 80],
      ["claude-opus-5", 10, 12.5, 20, 1, 50],
      ["claude-opus-4-8", 10, 12.5, 20, 1, 50],
    ];
    const t = { input: 1e6, cacheRead: 0, cacheCreation: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };
    for (const [id, inp, w5, w1, rd, out] of rows) {
      const f = { fast: true };
      expect(usd(priceTurn(id, t, f).cost)).toBeCloseTo(inp, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheCreation: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 0 }, f).cost)).toBeCloseTo(w5, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheCreation: 1e6, cacheWrite5m: 0, cacheWrite1h: 1e6 }, f).cost)).toBeCloseTo(w1, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, cacheRead: 1e6 }, f).cost)).toBeCloseTo(rd, 9);
      expect(usd(priceTurn(id, { ...t, input: 0, output: 1e6 }, f).cost)).toBeCloseTo(out, 9);
    }
  });

  it("fast on a model without a published fast rate is na(fast_rate_unpublished), never a standard price", () => {
    for (const id of ["claude-opus-4-7", "claude-sonnet-4-6", "claude-haiku-5-5"]) {
      const r = priceTurn(id, base, { fast: true });
      expect(r.cost).toEqual({ kind: "na", reason: "fast_rate_unpublished" });
      for (const v of Object.values(r.costSplit)) expect(v).toEqual({ kind: "na", reason: "fast_rate_unpublished" });
    }
  });

  it("ATTACK-4 split present but sum != cache_creation => cacheWrite and total are na (both directions)", () => {
    // total says 1M, split sums to 0 (previously a silent $0)
    const a = priceTurn("claude-sonnet-5-5", { ...base, cacheCreation: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(a.costSplit.cacheWrite).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(a.cost).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    // split says 500k, total says 0 (previously priced $1.25)
    const b = priceTurn("claude-sonnet-5-5", { ...base, cacheCreation: 0, cacheWrite5m: 500_000, cacheWrite1h: 0 });
    expect(b.costSplit.cacheWrite).toEqual({ kind: "na", reason: "inconsistent_cache_split" });
    expect(b.cost.kind).toBe("na");
  });

  it("ATTACK-7 missing cache fields make that component and the total na, never 0", () => {
    const w = priceTurn("claude-sonnet-4-6", { ...base, cacheCreation: 0, cacheWrite5m: null, cacheWrite1h: null }, { cacheCreationMissing: true });
    expect(w.costSplit.cacheWrite).toEqual({ kind: "na", reason: "cache_creation_missing" });
    expect(w.cost).toEqual({ kind: "na", reason: "cache_creation_missing" });
    expect(w.costSplit.uncached.kind).toBe("usd"); // other components still priced
    const r = priceTurn("claude-sonnet-4-6", { ...base, cacheRead: 0 }, { cacheReadMissing: true });
    expect(r.costSplit.cacheRead).toEqual({ kind: "na", reason: "cache_read_missing" });
    expect(r.cost).toEqual({ kind: "na", reason: "cache_read_missing" });
  });

  it("local ids stay local0 regardless of cache anomalies", () => {
    expect(priceTurn("qwen3-coder-30b-a3b", base, { cacheCreationMissing: true, fast: true }).cost).toEqual({ kind: "local0" });
  });

  it("source cites the pricing page and documents what is not modelled", () => {
    const src = readFileSync(join(here, "..", "model-rates.ts"), "utf8");
    expect(src).toContain("https://platform.claude.com/docs/en/about-claude/pricing");
    expect(src).toMatch(/NOT modelled/);
  });
});

describe("priceTurn: non-Anthropic", () => {
  it("unregistered id is unknown everywhere, never 0", () => {
    const r = priceTurn("some-new-model", base);
    expect(r.provider).toBe("unknown");
    const unknown = { kind: "unknown", reason: "unregistered_model" };
    expect(r.cost).toEqual(unknown);
    for (const v of Object.values(r.costSplit)) expect(v).toEqual(unknown);
  });

  it("registered local id is local0", () => {
    const r = priceTurn("qwen3-coder-30b-a3b", base);
    expect(r.provider).toBe("local");
    expect(r.cost).toEqual({ kind: "local0" });
  });

  it("Fireworks is an estimate; cache-write tokens are na because no rate is published", () => {
    const noWrites = { ...base, cacheCreation: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    const r = priceTurn("accounts/fireworks/models/kimi-k2p7-code", noWrites);
    expect(r.provider).toBe("fireworks");
    expect(r.cost).toMatchObject({ kind: "usd", label: "estimate" });
    expect(usd(r.cost)).toBeCloseTo((1000 * 0.95 + 2000 * 0.19 + 500 * 4.0) / 1e6, 10);

    const withWrites = priceTurn("accounts/fireworks/models/kimi-k2p7-code", base);
    expect(withWrites.costSplit.cacheWrite).toEqual({
      kind: "na",
      reason: "cache_write_rate_unpublished",
    });
    expect(withWrites.cost.kind).toBe("na");
  });

  it("local ids observed in the T0 live runs are registered at $0 (bare ids as recorded by assistant messages)", () => {
    for (const id of ["qwen3.8-27b", "inkling-2-mini", "gemma-4-31b-it-qat"]) {
      expect(providerOf(id)).toBe("local");
      expect(priceTurn(id, base).cost).toEqual({ kind: "local0" });
    }
    // the provider-prefixed form only appears in proxy.log model=, never as an assistant model: stays unregistered
    expect(lookupRate("cand-qwen38/qwen3.8-27b")).toBeNull();
  });

  it("providerOf mirrors the registry", () => {
    expect(providerOf("claude-haiku-4-5")).toBe("anthropic");
    expect(providerOf("nope")).toBe("unknown");
  });
});

describe("sumCostValues", () => {
  it("sums usd only and flags partial when unknown values are left out", () => {
    const a: CostValue = { kind: "usd", usd: 1, label: "list_price_estimate_not_billed" };
    const b: CostValue = { kind: "usd", usd: 2, label: "list_price_estimate_not_billed" };
    const u: CostValue = { kind: "unknown", reason: "unregistered_model" };
    expect(sumCostValues([a, b])).toEqual({
      total: { kind: "usd", usd: 3, label: "list_price_estimate_not_billed" },
      partial: false,
    });
    expect(sumCostValues([a, u]).partial).toBe(true);
    expect(sumCostValues([a, u]).total).toMatchObject({ kind: "usd", usd: 1 });
  });

  it("all-unknown stays unknown, all-local is local0, empty is na", () => {
    const u: CostValue = { kind: "unknown", reason: "unregistered_model" };
    expect(sumCostValues([u, u])).toEqual({ total: u, partial: true });
    expect(sumCostValues([{ kind: "local0" }, { kind: "local0" }])).toEqual({
      total: { kind: "local0" },
      partial: false,
    });
    expect(sumCostValues([]).total).toEqual({ kind: "na", reason: "no_turns" });
  });

  it("mixed providers downgrade the label to estimate", () => {
    const r = sumCostValues([
      { kind: "usd", usd: 1, label: "list_price_estimate_not_billed" },
      { kind: "usd", usd: 1, label: "estimate" },
    ]);
    expect(r.total).toMatchObject({ label: "estimate" });
  });
});

describe("SC-21 guard: no ?? 0 on cost values, no MODEL_COSTS import", () => {
  it("model-rates.ts has neither", () => {
    const src = readFileSync(join(here, "..", "model-rates.ts"), "utf8");
    expect(src).not.toMatch(/\?\?\s*0\b/);
    expect(src).not.toMatch(/MODEL_COSTS/);
  });
});

describe("fixtures: every transcript model is registered", () => {
  const dir = join(here, "..", "..", "..", "engine", "src", "__tests__", "fixtures", "run-explorer");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")) : [];

  it("finds the fixtures", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const f of files) {
    it(`${f}`, () => {
      const models = new Set<string>();
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (line.trim() === "") continue;
        let d: { type?: string; message?: { model?: string } };
        try {
          d = JSON.parse(line);
        } catch {
          continue;
        }
        if (d.type === "assistant" && typeof d.message?.model === "string") models.add(d.message.model);
      }
      models.delete("<synthetic>");
      const unregistered = [...models].filter((m) => lookupRate(m) === null);
      // Fixtures named unregistered-*.jsonl exist to exercise "price unknown".
      if (f.startsWith("unregistered-")) {
        expect(unregistered.length).toBeGreaterThan(0);
      } else {
        expect(unregistered).toEqual([]);
      }
    });
  }
});

describe("priceRequest (ingest + read-time re-pricing)", () => {
  const M = 1_000_000;
  const u = (o: Partial<RequestUsage> = {}): RequestUsage => ({ input: M, output: M, cacheCreation: 0, cacheRead: 0, ...o });

  it("prices Claude by exact id: the lead-verified official rates (USD per MTok)", () => {
    // Opus 5.5: in 4 / out 20 / read 0.20 / 5m 5 / 1h 8
    expect(priceRequest("claude-opus-5-5", u())).toEqual({ status: "priced", usd: 24 });
    expect(priceRequest("claude-opus-5-5", u({ input: 0, output: 0, cacheRead: M })).usd).toBeCloseTo(0.2, 9);
    expect(priceRequest("claude-opus-5-5", u({ input: 0, output: 0, cacheCreation: M, cacheWrite5m: M, cacheWrite1h: 0 })).usd).toBeCloseTo(5, 9);
    expect(priceRequest("claude-opus-5-5", u({ input: 0, output: 0, cacheCreation: M, cacheWrite5m: 0, cacheWrite1h: M })).usd).toBeCloseTo(8, 9);
    // Sonnet 5.5: 2 / 10 / 0.10 / 2.50 / 4
    expect(priceRequest("claude-sonnet-5-5", u()).usd).toBeCloseTo(12, 9);
    expect(priceRequest("claude-sonnet-5-5", u({ input: 0, output: 0, cacheRead: M })).usd).toBeCloseTo(0.1, 9);
    expect(priceRequest("claude-sonnet-5-5", u({ input: 0, output: 0, cacheCreation: M, cacheWrite5m: M, cacheWrite1h: 0 })).usd).toBeCloseTo(2.5, 9);
    expect(priceRequest("claude-sonnet-5-5", u({ input: 0, output: 0, cacheCreation: M, cacheWrite5m: 0, cacheWrite1h: M })).usd).toBeCloseTo(4, 9);
  });

  it("Haiku 5.5 is tiered per request: <=100k prompt 0.10/0.50/0.01/0.125/0.20, >100k 0.50/2.50/0.05/0.625/1.00", () => {
    const low = { input: 50_000, output: 10_000, cacheCreation: 20_000, cacheRead: 30_000, cacheWrite5m: 20_000, cacheWrite1h: 0 }; // prompt 100,000
    expect(priceRequest("claude-haiku-5-5", low).usd).toBeCloseTo((50_000 * 0.1 + 10_000 * 0.5 + 20_000 * 0.125 + 30_000 * 0.01) / M, 12);
    const high = { ...low, input: 50_001 }; // prompt 100,001
    expect(priceRequest("claude-haiku-5-5", high).usd).toBeCloseTo((50_001 * 0.5 + 10_000 * 2.5 + 20_000 * 0.625 + 30_000 * 0.05) / M, 12);
    const high1h = { input: 200_000, output: 0, cacheCreation: M, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: M };
    expect(priceRequest("claude-haiku-5-5", high1h).usd).toBeCloseTo((200_000 * 0.5 + M * 1.0) / M, 12);
  });

  it("fast mode uses the published fast rates", () => {
    expect(priceRequest("claude-opus-5-5", u({ speed: "fast" })).usd).toBeCloseTo(48, 9);
  });

  it("unregistered or missing model is unpriced (null), never a tier price and never 0", () => {
    for (const m of ["claude-sonnet-4-7", "gpt-4o", "sonnet", "", null, undefined]) {
      expect(priceRequest(m, u()), String(m)).toEqual({ status: "unpriced", usd: null });
    }
  });

  it("zero tokens is a measured $0 for any model (e.g. <synthetic> error turns)", () => {
    expect(priceRequest("<synthetic>", u({ input: 0, output: 0 }))).toEqual({ status: "priced", usd: 0 });
  });

  it("registered local id is local0 ($0); usage the card cannot price is unpriced", () => {
    expect(priceRequest("qwen3.8-27b", u())).toEqual({ status: "local0", usd: 0 });
    expect(priceRequest("accounts/fireworks/models/glm-5p2", u({ cacheCreation: 10 })).status).toBe("unpriced");
  });
});

