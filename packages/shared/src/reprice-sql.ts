/**
 * reprice-sql.ts — SQL text for read-time re-pricing of turn_cost_facts rows by
 * EXACT model id from RATE_CARD (no DB rewrite). Pure string builders so the same
 * expressions back the dashboard (wrapped with drizzle's sql.raw) and the engine
 * oracle test that runs them on Postgres against priceRequest().
 *
 * Re-priced: rows whose cost came from our own static pricing (cost_source
 * 'split_static' | 'zero' | 'unpriced') and that carry tokens. Native costs
 * ('native_exact', incl. reconciled rows) and rows without tokens keep their
 * stored value. A model with no registered rate reads as NULL / 'unpriced'.
 *
 * Facts store neither the 5m/1h cache-write split nor usage.speed, so re-priced
 * cache writes use the 5m rate (the rate card's documented assumption for
 * unsplit writes) and fast-mode turns read at standard rates.
 *
 * Every identifier and number comes from code constants (RATE_CARD), never from
 * user input; model ids are quoted with '' escaping and the alias is validated.
 */

import { RATE_CARD, type RateSet } from "./model-rates.js";

/** cost_source values priced by us at ingest, therefore re-priced on read. */
export const REPRICED_COST_SOURCES = ["split_static", "zero", "unpriced"] as const;

const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const num = (n: number): string => {
  if (!Number.isFinite(n)) throw new Error(`non-finite rate ${n}`);
  return String(n);
};

interface Cols {
  model: string;
  input: string;
  output: string;
  cacheWrite: string;
  cacheRead: string;
  costUsd: string;
  costSource: string;
}

function cols(alias?: string): Cols {
  if (alias !== undefined && !/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`bad alias ${alias}`);
  const c = (name: string): string => (alias ? `${alias}."${name}"` : `"${name}"`);
  return {
    model: c("model"),
    input: `COALESCE(${c("input_tok")}, 0)`,
    output: `COALESCE(${c("output_tok")}, 0)`,
    cacheWrite: `COALESCE(${c("cache_write_tok")}, 0)`,
    cacheRead: `COALESCE(${c("cache_read_tok")}, 0)`,
    costUsd: c("cost_usd"),
    costSource: c("cost_source"),
  };
}

function rateExpr(c: Cols, r: RateSet): string {
  const parts = [
    `${c.input} * ${num(r.inputPerM)}`,
    `${c.output} * ${num(r.outputPerM)}`,
    `${c.cacheRead} * ${num(r.cacheReadPerM)}`,
  ];
  // Unpublished cache-write rate: any cache-write tokens make the row unpriceable (NULL), never 0.
  const cw =
    r.cacheWrite5mPerM === null
      ? `CASE WHEN ${c.cacheWrite} > 0 THEN NULL ELSE 0 END`
      : `${c.cacheWrite} * ${num(r.cacheWrite5mPerM)}`;
  return `((${parts.join(" + ")} + ${cw})::double precision / 1000000)`;
}

/** Rate-card list price of the row's tokens by exact model id; NULL for an unregistered model. */
function ratePriceRaw(c: Cols): string {
  const whens: string[] = [];
  for (const [id, e] of Object.entries(RATE_CARD)) {
    let expr: string;
    if (e.provider === "local") expr = "0::double precision";
    else if (e.highTier) {
      const prompt = `(${c.input} + ${c.cacheRead} + ${c.cacheWrite})`;
      expr = `CASE WHEN ${prompt} > ${num(e.highTier.abovePromptTokens)} THEN ${rateExpr(c, e.highTier.rates)} ELSE ${rateExpr(c, e)} END`;
    } else expr = rateExpr(c, e);
    whens.push(`WHEN ${lit(id)} THEN ${expr}`);
  }
  return `(CASE ${c.model} ${whens.join(" ")} ELSE NULL END)`;
}

function repriceableRaw(c: Cols): string {
  const sources = REPRICED_COST_SOURCES.map(lit).join(", ");
  return `(${c.costSource} IN (${sources}) AND (${c.input} + ${c.output} + ${c.cacheWrite} + ${c.cacheRead}) > 0)`;
}

/** USD of one fact row on read: re-priced when we priced it, stored when native. */
export function repricedFactCostSqlText(alias?: string): string {
  const c = cols(alias);
  return `(CASE WHEN ${repriceableRaw(c)} THEN ${ratePriceRaw(c)} ELSE ${c.costUsd} END)`;
}

/**
 * cost_source of one fact row on read: 'unpriced' when re-pricing finds no
 * registered rate; a stored 'unpriced' row whose model has since been
 * registered reads as 'split_static'.
 */
export function repricedFactSourceSqlText(alias?: string): string {
  const c = cols(alias);
  return (
    `(CASE WHEN ${repriceableRaw(c)} THEN (CASE WHEN ${ratePriceRaw(c)} IS NULL THEN 'unpriced' ` +
    `WHEN ${c.costSource} = 'unpriced' THEN 'split_static' ELSE ${c.costSource} END) ELSE ${c.costSource} END)`
  );
}
