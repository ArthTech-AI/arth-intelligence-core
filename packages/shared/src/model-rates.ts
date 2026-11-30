/**
 * model-rates.ts — exact-model-id rate card for the Run Explorer.
 *
 * Design rules (plan B2, SC-3/4/5/21/22/23):
 *  - Keyed by EXACT model id as reported by the transcript. No tier fallbacks:
 *    an id that is not registered is "price unknown", never a guessed price
 *    and never $0.
 *  - Every price carries its source and the date that source was verified.
 *    A price that cannot be cited is NOT registered.
 *  - $0 exists only for registered local models (`local0`).
 *  - Cost is derived at read time; nothing here is persisted.
 *
 * Units: USD per 1,000,000 tokens.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type CostValue =
  | { kind: "usd"; usd: number; label: "list_price_estimate_not_billed" | "estimate" }
  | { kind: "local0" }
  | { kind: "unknown"; reason: "unregistered_model" }
  | { kind: "na"; reason: string };

export type Provider = "anthropic" | "fireworks" | "local" | "unknown";

export type CostSplitKey = "uncached" | "cacheRead" | "cacheWrite" | "output";

export interface PriceOptions {
  /** Usage record said speed "fast": priced at the published fast rates, or na("fast_rate_unpublished"). */
  fast?: boolean;
  /** usage.cache_creation_input_tokens was absent: the cache-write component is na, never 0. */
  cacheCreationMissing?: boolean;
  /** usage.cache_read_input_tokens was absent: the cache-read component is na, never 0. */
  cacheReadMissing?: boolean;
}

export interface TurnTokens {
  input: number;
  cacheRead: number;
  /** Total cache-creation tokens (always present in transcripts). */
  cacheCreation: number;
  /** TTL split; null when the transcript predates the split ("split unavailable"). */
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  output: number;
}

/** One set of per-1M-token rates. */
export interface RateSet {
  /** USD per 1M tokens. */
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  /** null = the provider publishes no cache-write price (cache-write tokens then price as "na"). */
  cacheWrite5mPerM: number | null;
  cacheWrite1hPerM: number | null;
}

export interface RateEntry extends RateSet {
  provider: Exclude<Provider, "unknown">;
  /**
   * Per-request price tier (Haiku 5.5): when the request's prompt length
   * (input + cache read + cache creation) is strictly greater than
   * `abovePromptTokens`, ALL components of that request use `rates`.
   */
  highTier?: { abovePromptTokens: number; rates: RateSet };
  /**
   * Published fast-mode rates (speed "fast"). Input/output are the published
   * fast prices; cache rates apply this model's own cache multipliers on top of
   * the fast input price (equal to fast/standard x the standard cache rates).
   */
  fast?: RateSet;
  /** Date the price was last checked against `source` (YYYY-MM-DD). */
  asOf: string;
  /** Where the price was read from (file or URL). */
  source: string;
}

export interface PricedTurn {
  provider: Provider;
  cost: CostValue;
  costSplit: Record<CostSplitKey, CostValue>;
}

// ─── Rate card ────────────────────────────────────────────────────────────────

/** Bump on any change to RATE_CARD entries. */
export const RATE_CARD_VERSION = "2026-11-29.4";
/** Date the card was last assembled/reviewed (YYYY-MM-DD). Shown in CLI and dashboard (SC-22). */
export const RATE_CARD_DATE = "2026-11-29";

const ANTHROPIC_SOURCE =
  "https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-11-29; " +
  "cross-checked with the claude-api skill reference cached 2026-11-03)";
const ANTHROPIC_AS_OF = "2026-11-29";
/**
 * Exact API ids for models whose id is a dated snapshot (pre-4.6 generation).
 * The ids are as listed on the official model status table; the prices are the
 * pricing-page rows for the same display name. Only ids the page lists are
 * registered: no suffix is ever stripped or guessed.
 */
const ANTHROPIC_ID_SOURCE =
  ANTHROPIC_SOURCE +
  "; ids from https://platform.claude.com/docs/en/about-claude/model-deprecations (Model status table, fetched 2026-11-29)";

/**
 * Deliberately NOT modelled (cannot be detected from the transcript):
 * inference_geo "us" 1.1x multiplier, Batch 50%, negotiated discounts,
 * subscription plans. This is why every Claude dollar is labelled
 * "list-price estimate, not billed". Fast mode (usage speed "fast") IS priced,
 * from the published fast rates, for the models that publish them; fast on any
 * other model is na("fast_rate_unpublished").
 */

const FIREWORKS_SOURCE =
  "claude-agents/tests/eval/pricing.yml generated from providers/*-fireworks.yml " +
  "(verified 2026-08-16 against docs.fireworks.ai/serverless/pricing, Standard tier)";
const FIREWORKS_AS_OF = "2026-08-16";

const LOCAL_SOURCE =
  "claude-agents/providers/qwen-lmstudio.yml, qwen-ollama.yml (local hosting, pricing 0.0); " +
  "qwen3.8-27b, inkling-2-mini, gemma-4-31b-it-qat: ids recorded in live local runs (T0 captures, 2026-11-29)";
const LOCAL_AS_OF = "2026-11-29";

type AnthropicRates = [input: number, write5m: number, write1h: number, read: number, output: number];

function anthropicRates([input, write5m, write1h, read, output]: AnthropicRates): RateSet {
  return {
    inputPerM: input,
    outputPerM: output,
    cacheReadPerM: read,
    cacheWrite5mPerM: write5m,
    cacheWrite1hPerM: write1h,
  };
}

function anthropic(
  r: AnthropicRates,
  highTier?: { abovePromptTokens: number; rates: AnthropicRates },
  fast?: AnthropicRates,
  source: string = ANTHROPIC_SOURCE,
): RateEntry {
  return {
    provider: "anthropic",
    ...anthropicRates(r),
    ...(fast ? { fast: anthropicRates(fast) } : {}),
    ...(highTier
      ? { highTier: { abovePromptTokens: highTier.abovePromptTokens, rates: anthropicRates(highTier.rates) } }
      : {}),
    asOf: ANTHROPIC_AS_OF,
    source,
  };
}

/** A dated snapshot id (see ANTHROPIC_ID_SOURCE). */
function anthropicDated(r: AnthropicRates): RateEntry {
  return anthropic(r, undefined, undefined, ANTHROPIC_ID_SOURCE);
}

function fireworks(inputPerM: number, outputPerM: number, cacheReadPerM: number): RateEntry {
  return {
    provider: "fireworks",
    inputPerM,
    outputPerM,
    cacheReadPerM,
    cacheWrite5mPerM: null,
    cacheWrite1hPerM: null,
    asOf: FIREWORKS_AS_OF,
    source: FIREWORKS_SOURCE,
  };
}

function local(): RateEntry {
  return {
    provider: "local",
    inputPerM: 0,
    outputPerM: 0,
    cacheReadPerM: 0,
    cacheWrite5mPerM: 0,
    cacheWrite1hPerM: 0,
    asOf: LOCAL_AS_OF,
    source: LOCAL_SOURCE,
  };
}

/**
 * Registered ids only. Unknown ids stay unregistered => "price unknown";
 * suffixes are never stripped. Dated snapshot ids are registered one by one,
 * only where the official model status table lists that exact id.
 */
export const RATE_CARD: Readonly<Record<string, RateEntry>> = Object.freeze({
  // Anthropic — USD/1M: [input, cache write 5m, cache write 1h, cache read, output]
  "claude-fable-5-2": anthropic([8, 10, 16, 0.2, 40], undefined, [16, 20, 32, 0.4, 80]),
  "claude-mythos-5-2": anthropic([8, 10, 16, 0.2, 40], undefined, [16, 20, 32, 0.4, 80]),
  "claude-fable-5-1": anthropic([10, 12.5, 20, 0.25, 50]),
  "claude-mythos-5-1": anthropic([10, 12.5, 20, 0.25, 50]),
  "claude-fable-5": anthropic([10, 12.5, 20, 1, 50]),
  "claude-mythos-5": anthropic([10, 12.5, 20, 1, 50]),
  "claude-opus-5-5": anthropic([4, 5, 8, 0.2, 20], undefined, [8, 10, 16, 0.4, 40]),
  "claude-opus-5": anthropic([5, 6.25, 10, 0.5, 25], undefined, [10, 12.5, 20, 1, 50]),
  "claude-opus-4-8": anthropic([5, 6.25, 10, 0.5, 25], undefined, [10, 12.5, 20, 1, 50]),
  "claude-opus-4-7": anthropic([5, 6.25, 10, 0.5, 25]),
  "claude-opus-4-6": anthropic([5, 6.25, 10, 0.5, 25]),
  "claude-opus-4-5": anthropic([5, 6.25, 10, 0.5, 25]),
  "claude-sonnet-5-5": anthropic([2, 2.5, 4, 0.1, 10]),
  "claude-sonnet-5": anthropic([2, 2.5, 4, 0.2, 10]),
  "claude-sonnet-4-6": anthropic([3, 3.75, 6, 0.3, 15]),
  "claude-sonnet-4-5": anthropic([3, 3.75, 6, 0.3, 15]),
  // Haiku 5.5: per-request tier on prompt length (input + cache read + cache creation).
  "claude-haiku-5-5": anthropic([0.1, 0.125, 0.2, 0.01, 0.5], {
    abovePromptTokens: 100_000,
    rates: [0.5, 0.625, 1, 0.05, 2.5],
  }),
  "claude-haiku-4-5": anthropic([1, 1.25, 2, 0.1, 5]),

  // Dated snapshot ids (exact API ids from the model status table; prices from the pricing page).
  "claude-opus-4-5-20251101": anthropicDated([5, 6.25, 10, 0.5, 25]),
  "claude-sonnet-4-5-20250929": anthropicDated([3, 3.75, 6, 0.3, 15]),
  "claude-haiku-4-5-20251001": anthropicDated([1, 1.25, 2, 0.1, 5]),
  // Retired on the Claude API, still served on Bedrock / Google Cloud; still on the pricing page.
  "claude-opus-4-1-20250805": anthropicDated([15, 18.75, 30, 1.5, 75]),
  "claude-opus-4-20250514": anthropicDated([15, 18.75, 30, 1.5, 75]),
  "claude-sonnet-4-20250514": anthropicDated([3, 3.75, 6, 0.3, 15]),

  // Fireworks Standard serverless — USD/1M: input, output, cached input
  "accounts/fireworks/models/kimi-k2p7-code": fireworks(0.95, 4.0, 0.19),
  "accounts/fireworks/models/glm-5p2": fireworks(1.4, 4.4, 0.14),
  "accounts/fireworks/models/qwen3p7-plus": fireworks(0.4, 1.6, 0.08),
  "accounts/fireworks/models/deepseek-v4-pro-0813": fireworks(1.74, 3.48, 0.145),

  // Local (LM Studio / Ollama) — forced $0
  "qwen2.5-coder-7b-instruct": local(),
  "qwen3-coder-30b-a3b": local(),
  "qwen2.5-coder:7b": local(),
  "qwen3-coder:30b-a3b": local(),
  "qwen3.8-27b": local(),
  "inkling-2-mini": local(),
  "gemma-4-31b-it-qat": local(),
});

export function lookupRate(model: string): RateEntry | null {
  return Object.prototype.hasOwnProperty.call(RATE_CARD, model) ? RATE_CARD[model]! : null;
}

export function providerOf(model: string): Provider {
  return lookupRate(model)?.provider ?? "unknown";
}

// ─── Pricing ──────────────────────────────────────────────────────────────────

const PER_M = 1_000_000;

function usdValue(entry: RateEntry, usd: number, estimate: boolean): CostValue {
  if (entry.provider === "local") return { kind: "local0" };
  return {
    kind: "usd",
    usd,
    label: entry.provider === "anthropic" && !estimate ? "list_price_estimate_not_billed" : "estimate",
  };
}

/** Rate set for one request: fast rates, else the high tier (all components) when the prompt exceeds the threshold. */
function ratesFor(entry: RateEntry, t: TurnTokens, fast: boolean): RateSet | null {
  if (fast && entry.provider === "anthropic") return entry.fast ? entry.fast : null;
  if (entry.highTier) {
    const prompt = t.input + t.cacheRead + t.cacheCreation;
    if (prompt > entry.highTier.abovePromptTokens) return entry.highTier.rates;
  }
  return entry;
}

function cacheWriteCost(entry: RateEntry, r: RateSet, t: TurnTokens, o: PriceOptions): CostValue {
  if (o.cacheCreationMissing === true) return { kind: "na", reason: "cache_creation_missing" };
  const splitPresent = t.cacheWrite5m !== null && t.cacheWrite1h !== null;
  if (splitPresent && t.cacheWrite5m! + t.cacheWrite1h! !== t.cacheCreation) {
    return { kind: "na", reason: "inconsistent_cache_split" };
  }
  if (t.cacheCreation === 0) return usdValue(entry, 0, false); // measured zero tokens, not missing data
  const r5 = r.cacheWrite5mPerM;
  const r1 = r.cacheWrite1hPerM;
  if (r5 === null || r1 === null) {
    return { kind: "na", reason: "cache_write_rate_unpublished" };
  }
  if (splitPresent) {
    return usdValue(entry, (t.cacheWrite5m! * r5 + t.cacheWrite1h! * r1) / PER_M, false);
  }
  // assumption: unsplit cache writes priced at 5m TTL rate; unverified
  // The component (and any turn total containing it) is labelled "estimate".
  return usdValue(entry, (t.cacheCreation * r5) / PER_M, true);
}

/** Sum of component costs; any non-priced component makes the turn total that component's non-priced value. */
function sumCosts(entry: RateEntry, parts: CostValue[]): CostValue {
  let usd = 0;
  let estimate = false;
  for (const p of parts) {
    if (p.kind === "usd") {
      usd += p.usd;
      if (p.label === "estimate") estimate = true;
    } else if (p.kind === "local0") continue;
    else return p;
  }
  return usdValue(entry, usd, estimate);
}

/**
 * Price one turn. Unregistered model => every cost is `unknown`
 * (never 0, never a fallback tier). Missing or inconsistent usage fields make
 * the affected component (and the turn total) `na`, never 0. `opts.fast`
 * (usage speed "fast") uses the published fast rates; models without a
 * published fast rate get na("fast_rate_unpublished").
 */
export function priceTurn(model: string, t: TurnTokens, opts: PriceOptions = {}): PricedTurn {
  const entry = lookupRate(model);
  if (entry === null) {
    const unknown: CostValue = { kind: "unknown", reason: "unregistered_model" };
    return {
      provider: "unknown",
      cost: unknown,
      costSplit: { uncached: unknown, cacheRead: unknown, cacheWrite: unknown, output: unknown },
    };
  }
  if (entry.provider === "local") {
    const z: CostValue = { kind: "local0" };
    return { provider: "local", cost: z, costSplit: { uncached: z, cacheRead: z, cacheWrite: z, output: z } };
  }
  const r = ratesFor(entry, t, opts.fast === true);
  if (r === null) {
    const na: CostValue = { kind: "na", reason: "fast_rate_unpublished" };
    return { provider: entry.provider, cost: na, costSplit: { uncached: na, cacheRead: na, cacheWrite: na, output: na } };
  }
  const costSplit: Record<CostSplitKey, CostValue> = {
    uncached: usdValue(entry, (t.input * r.inputPerM) / PER_M, false),
    cacheRead:
      opts.cacheReadMissing === true
        ? { kind: "na", reason: "cache_read_missing" }
        : usdValue(entry, (t.cacheRead * r.cacheReadPerM) / PER_M, false),
    cacheWrite: cacheWriteCost(entry, r, t, opts),
    output: usdValue(entry, (t.output * r.outputPerM) / PER_M, false),
  };
  const cost = sumCosts(entry, [
    costSplit.uncached,
    costSplit.cacheRead,
    costSplit.cacheWrite,
    costSplit.output,
  ]);
  return { provider: entry.provider, cost, costSplit };
}

/**
 * Add CostValues for a session/model total. Sums `usd` only; returns the
 * total plus whether any non-usd/non-local0 value was left out (partial).
 */
export function sumCostValues(values: CostValue[]): { total: CostValue; partial: boolean } {
  let usd = 0;
  let sawUsd = false;
  let label: "list_price_estimate_not_billed" | "estimate" = "list_price_estimate_not_billed";
  let sawLocal = false;
  let missing: CostValue | null = null;
  let partial = false;
  for (const v of values) {
    if (v.kind === "usd") {
      usd += v.usd;
      if (sawUsd && v.label !== label) label = "estimate"; // mixed providers: weakest label
      else if (!sawUsd) label = v.label;
      sawUsd = true;
    } else if (v.kind === "local0") {
      sawLocal = true;
    } else {
      partial = true;
      missing = missing ?? v;
    }
  }
  if (sawUsd) return { total: { kind: "usd", usd, label }, partial };
  if (sawLocal && missing === null) return { total: { kind: "local0" }, partial: false };
  if (missing !== null) return { total: missing, partial: true };
  return { total: { kind: "na", reason: "no_turns" }, partial: false };
}

// ─── Per-request USD (ingest and read-time re-pricing) ─────────────────────────

/** Token counts of ONE request, as recorded in a transcript usage block. */
export interface RequestUsage {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  /** 5m / 1h cache-write split; null/undefined when not recorded (priced at the 5m rate, per priceTurn). */
  cacheWrite5m?: number | null;
  cacheWrite1h?: number | null;
  /** usage.speed; "fast" prices at the published fast rates. */
  speed?: string | null;
  cacheCreationMissing?: boolean;
  cacheReadMissing?: boolean;
}

export type RequestPrice =
  | { status: "priced"; usd: number }
  | { status: "local0"; usd: 0 }
  | { status: "unpriced"; usd: null };

/**
 * Price one request by EXACT model id from RATE_CARD. A request with no tokens
 * at all is a measured $0 whatever the model (e.g. Claude Code's "<synthetic>"
 * error turns). An unregistered or missing model, or usage the card cannot price
 * (na), is "unpriced": never a guessed tier price and never 0.
 */
export function priceRequest(model: string | null | undefined, u: RequestUsage): RequestPrice {
  if (u.input + u.output + u.cacheCreation + u.cacheRead === 0) return { status: "priced", usd: 0 };
  if (!model) return { status: "unpriced", usd: null };
  const split = u.cacheWrite5m != null && u.cacheWrite1h != null;
  const p = priceTurn(
    model,
    {
      input: u.input,
      cacheRead: u.cacheRead,
      cacheCreation: u.cacheCreation,
      cacheWrite5m: split ? u.cacheWrite5m! : null,
      cacheWrite1h: split ? u.cacheWrite1h! : null,
      output: u.output,
    },
    { fast: u.speed === "fast", cacheCreationMissing: u.cacheCreationMissing, cacheReadMissing: u.cacheReadMissing },
  );
  if (p.cost.kind === "local0") return { status: "local0", usd: 0 };
  if (p.cost.kind === "usd" && Number.isFinite(p.cost.usd)) return { status: "priced", usd: p.cost.usd };
  return { status: "unpriced", usd: null };
}

