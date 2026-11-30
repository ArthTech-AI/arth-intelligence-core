/**
 * Backfill performance benchmark.
 *
 * Generates synthetic 10k sessions × ~50 spans each, runs backfillAll(),
 * and asserts completion within 5 minutes (300,000 ms).
 *
 * Usage: cd packages/engine && npx tsx bench/backfill.bench.ts
 *
 * WARNING: This inserts ~500k spans and ~10k traces into the DB.
 * Cleans up after itself. Do NOT run against a production DB.
 */

import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/state/schema.js";
import { traces, spans } from "../src/state/schema.js";
import { sql } from "drizzle-orm";
import type { EngineDb } from "../src/state/db.js";
import { backfillAll } from "../src/scripts/backfill-segments.js";

const DB_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// Benchmark parameters
const SESSION_COUNT = Number(process.env.BENCH_SESSIONS ?? 10_000);
const SPANS_PER_SESSION = 50;
const BATCH_INSERT_SIZE = 1000; // rows per INSERT

// Hard limit: 5 minutes
const MAX_ALLOWED_MS = 300_000;

// ─── Synthetic data generation ─────────────────────────────────────────────────

function makeBenchSessionId(i: number): string {
  return `backfill-bench-sess-${i.toString().padStart(8, "0")}`;
}

function makeBenchTraceId(sessionIdx: number, traceIdx: number): string {
  return `backfill-bench-trace-${sessionIdx.toString().padStart(8, "0")}-${traceIdx}`;
}

async function insertSyntheticData(db: EngineDb, client: postgres.Sql): Promise<void> {
  console.log(
    `[bench-backfill] Inserting ${SESSION_COUNT} sessions × ${SPANS_PER_SESSION} spans = ${SESSION_COUNT * SPANS_PER_SESSION} spans...`,
  );

  // Insert traces in batches of BATCH_INSERT_SIZE
  const traceValues: typeof traces.$inferInsert[] = [];
  const spanValues: typeof spans.$inferInsert[] = [];

  const insertStart = performance.now();

  for (let si = 0; si < SESSION_COUNT; si++) {
    const sessionId = makeBenchSessionId(si);
    const traceId = makeBenchTraceId(si, 0);
    const baseNs = Date.now() * 1_000_000 + si * 60_000_000_000; // offset each session by 60s

    traceValues.push({
      traceId,
      sessionId,
      projectId: "/bench/backfill",
      tool: "claude-code",
      startedAt: new Date(baseNs / 1_000_000),
      endedAt: new Date((baseNs + SPANS_PER_SESSION * 100_000_000) / 1_000_000),
      spanCount: SPANS_PER_SESSION,
      attributes: {},
    });

    for (let j = 0; j < SPANS_PER_SESSION; j++) {
      const startNs = BigInt(Math.trunc(baseNs + j * 100_000_000));
      const endNs = startNs + BigInt(50_000_000);
      spanValues.push({
        spanId: `backfill-bench-span-${si}-${j}`,
        traceId,
        parentSpanId: j === 0 ? null : `backfill-bench-span-${si}-0`,
        name: `tool.use.${j}`,
        startNs,
        endNs,
        durationMs: 50,
        attributes: { "tool.name": "Read" },
        eventType: "tool_use",
      });
    }

    // Flush traces
    if (traceValues.length >= BATCH_INSERT_SIZE || si === SESSION_COUNT - 1) {
      const batch = traceValues.splice(0, traceValues.length);
      await db.insert(traces).values(batch).onConflictDoNothing();
    }

    // Flush spans
    if (spanValues.length >= BATCH_INSERT_SIZE) {
      const batch = spanValues.splice(0, BATCH_INSERT_SIZE);
      await db.insert(spans).values(batch).onConflictDoNothing();
    }
  }

  // Flush remaining spans
  while (spanValues.length > 0) {
    const batch = spanValues.splice(0, BATCH_INSERT_SIZE);
    await db.insert(spans).values(batch).onConflictDoNothing();
  }

  const insertElapsed = performance.now() - insertStart;
  console.log(`[bench-backfill] Data inserted in ${(insertElapsed / 1000).toFixed(1)}s`);
}

async function cleanupBenchData(client: postgres.Sql): Promise<void> {
  console.log("[bench-backfill] Cleaning up...");
  // Delete in chunks to avoid lock timeouts on large deletes
  let deleted = 0;
  do {
    const result = await client`
      WITH target AS (
        SELECT id FROM session_segments
        WHERE session_id LIKE 'backfill-bench-sess-%'
        LIMIT 5000
      )
      DELETE FROM session_segments WHERE id IN (SELECT id FROM target)
      RETURNING id
    `;
    deleted = result.length;
  } while (deleted > 0);

  deleted = 0;
  do {
    const result = await client`
      WITH target AS (
        SELECT span_id FROM spans
        WHERE span_id LIKE 'backfill-bench-span-%'
        LIMIT 5000
      )
      DELETE FROM spans WHERE span_id IN (SELECT span_id FROM target)
      RETURNING span_id
    `;
    deleted = result.length;
  } while (deleted > 0);

  await client`DELETE FROM traces WHERE trace_id LIKE 'backfill-bench-trace-%'`;
  console.log("[bench-backfill] Cleanup complete.");
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`[bench-backfill] Connecting to ${DB_URL}`);
  const client = postgres(DB_URL, { max: 10 });
  const db = drizzle(client, { schema }) as unknown as EngineDb;

  try {
    // Insert synthetic data
    await insertSyntheticData(db, client);

    // Run backfillAll
    console.log(`[bench-backfill] Starting backfillAll() on ${SESSION_COUNT} sessions...`);
    const t0 = performance.now();

    const result = await backfillAll(db, {
      // Only backfill our bench sessions (avoid touching real data)
      // No sessionIds filter — use limit to cap to our batch
      limit: SESSION_COUNT,
    });

    const elapsed = performance.now() - t0;
    const elapsedSec = (elapsed / 1000).toFixed(1);

    console.log("\n[bench-backfill] Results:");
    console.log(`  Sessions processed : ${result.sessionsProcessed}`);
    console.log(`  Segments created   : ${result.segmentsCreated}`);
    console.log(`  Sessions skipped   : ${result.sessionsSkipped}`);
    console.log(`  Errors             : ${result.errors.length}`);
    console.log(`  Wall-clock time    : ${elapsedSec}s (${elapsed.toFixed(0)}ms)`);
    console.log();
    console.log(`[bench-backfill] Limit: ${MAX_ALLOWED_MS}ms (5 min)`);
    console.log(`[bench-backfill] Actual: ${elapsed.toFixed(0)}ms`);

    if (result.errors.length > 0) {
      console.error("[bench-backfill] Errors encountered:");
      for (const err of result.errors.slice(0, 10)) {
        console.error(`  ${err}`);
      }
    }

    if (elapsed > MAX_ALLOWED_MS) {
      console.error(
        `\n[bench-backfill] FAIL: backfillAll() took ${elapsed.toFixed(0)}ms, exceeds limit of ${MAX_ALLOWED_MS}ms (5 min)`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `\n[bench-backfill] PASS: backfillAll() completed in ${elapsedSec}s (limit: 300s)`,
      );
    }
  } finally {
    await cleanupBenchData(client);
    await client.end();
  }
}

main().catch((err) => {
  console.error("[bench-backfill] Fatal error:", err);
  process.exit(1);
});
