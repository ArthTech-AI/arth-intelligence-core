/**
 * reclassify-skill-costs.ts — one-shot historical cost re-attribution.
 *
 * Companion to migration 0012. The migration backfills spans.skill_name and resets
 * turn_cost_facts.classified_at = NULL for affected sessions, but the engine only
 * classifies spans at ingest — it never re-runs over history. This script re-runs
 * classifySpanCosts over every span whose fact row was reset, so cost attribution
 * recomputes with the now-populated skills (Unattributed → real TK/UC owners).
 *
 * Usage:
 *   DATABASE_URL=postgres://arth:arth@localhost:5433/arth_engine \
 *     pnpm --filter @arth/engine exec tsx scripts/reclassify-skill-costs.ts
 *
 * Idempotent: re-running only re-touches rows still flagged classified_at IS NULL.
 */

import { sql } from "drizzle-orm";
import { createDb, closeDb } from "../src/state/db.js";
import { classifySpanCosts } from "../src/ingestion/classify-owner.js";

const BATCH = 500;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  const { db, client } = createDb(url);

  try {
    const rows = (await db.execute<{ span_id: string }>(sql`
      SELECT span_id FROM turn_cost_facts WHERE classified_at IS NULL
    `)) as unknown as { rows?: Array<{ span_id: string }> };
    const spanIds = (rows.rows ?? (rows as unknown as Array<{ span_id: string }>))
      .map((r) => r.span_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);

    console.log(`[reclassify] ${spanIds.length} span(s) to re-attribute`);

    let done = 0;
    for (let i = 0; i < spanIds.length; i += BATCH) {
      const batch = spanIds.slice(i, i + BATCH);
      await classifySpanCosts(db, batch);
      done += batch.length;
      if (done % 5000 === 0 || done === spanIds.length) {
        console.log(`[reclassify] ${done}/${spanIds.length}`);
      }
    }
    console.log("[reclassify] done");
  } finally {
    await closeDb(client);
  }
}

main().catch((err) => {
  console.error("[reclassify] failed:", err);
  process.exit(1);
});
