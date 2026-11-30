/**
 * Read-time re-pricing of turn_cost_facts (no DB rewrite).
 *
 * Old sessions were priced at ingest by the retired MODEL_COSTS tiers (opus
 * $15/$75, and Sonnet for any unrecognised name). Their stored `cost_usd` is
 * kept untouched; every dashboard read of a fact cost goes through these SQL
 * expressions instead, which price the row's tokens by its EXACT model id from
 * the rate card (packages/shared/src/model-rates.ts, cited to
 * https://platform.claude.com/docs/en/about-claude/pricing).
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
 * Identifiers and numbers below come from code constants (RATE_CARD), never
 * from user input; model ids are quoted with '' escaping.
 */

import { sql, type SQL } from "drizzle-orm";
import { repricedFactCostSqlText, repricedFactSourceSqlText } from "@arth/shared";

/** USD of one fact row as the dashboard should show it (re-priced when ours, stored when native). */
export function repricedFactCostSql(alias?: string): SQL {
  return sql.raw(repricedFactCostSqlText(alias));
}

/** cost_source of one fact row on read: 'unpriced' when re-pricing finds no registered rate. */
export function repricedFactSourceSql(alias?: string): SQL {
  return sql.raw(repricedFactSourceSqlText(alias));
}

// ─── Segment / session totals ──────────────────────────────────────────────────

interface SegmentCostInput {
  traceIdsCsv: string | null;
  costUsd: number | null;
}

/** Minimal surface of the dashboard DB handle used here (keeps this file testable). */
interface ExecDb {
  execute: (q: SQL) => Promise<unknown>;
}

const rowsOf = <T>(res: unknown): T[] =>
  ((res as { rows?: unknown[] }).rows ?? (res as unknown[])) as T[];

/**
 * Re-price segment costs on read. session_segments.cost_usd is the ingest-time
 * sum of span `cost.usd` (stale tier prices for old sessions). A segment is
 * re-priced only when NONE of its traces carries a native cost (traces.cost_usd)
 * and EVERY trace has fact rows; it then reads as the SUM of its re-priced facts
 * (NULL when no fact could be priced). Native or not-yet-classified segments keep
 * the stored value, so native totals are never double counted or replaced.
 *
 * Returns one value per input segment, in order.
 */
export async function repricedSegmentCosts(db: ExecDb, segments: SegmentCostInput[]): Promise<Array<number | null>> {
  const idsPerSeg = segments.map((s) =>
    (s.traceIdsCsv ?? "").split(",").map((x) => x.trim()).filter(Boolean),
  );
  const all = [...new Set(idsPerSeg.flat())];
  if (all.length === 0) return segments.map((s) => s.costUsd);

  const list = sql.join(all.map((id) => sql`${id}`), sql`, `);
  const [nativeRes, factRes] = await Promise.all([
    db.execute(sql`SELECT trace_id, cost_usd FROM traces WHERE trace_id IN (${list})`),
    db.execute(sql`
      SELECT trace_id,
             SUM(${repricedFactCostSql()})::text   AS usd,
             COUNT(${repricedFactCostSql()})::text AS priced
      FROM turn_cost_facts
      WHERE trace_id IN (${list})
      GROUP BY trace_id
    `),
  ]);
  const native = new Map<string, number | null>();
  for (const r of rowsOf<{ trace_id: string; cost_usd: number | string | null }>(nativeRes)) {
    native.set(r.trace_id, r.cost_usd === null ? null : Number(r.cost_usd));
  }
  const facts = new Map<string, { usd: number | null; priced: number }>();
  for (const r of rowsOf<{ trace_id: string; usd: string | null; priced: string }>(factRes)) {
    facts.set(r.trace_id, { usd: r.usd === null ? null : Number(r.usd), priced: Number(r.priced) });
  }

  return segments.map((seg, i) => {
    const ids = idsPerSeg[i]!;
    if (ids.length === 0) return seg.costUsd;
    if (ids.some((id) => native.get(id) != null)) return seg.costUsd; // native: authoritative, unchanged
    if (ids.some((id) => !facts.has(id))) return seg.costUsd; // not classified yet: nothing to re-price from
    let usd = 0;
    let priced = 0;
    for (const id of ids) {
      const f = facts.get(id)!;
      if (f.priced > 0 && f.usd !== null) {
        usd += f.usd;
        priced += f.priced;
      }
    }
    return priced > 0 ? usd : null;
  });
}
