/**
 * Latency baseline benchmark for persistNormalized().
 *
 * Records p50/p95/p99 latencies for replaying a synthetic 20-span batch
 * through the DB write path. Run BEFORE the segmenter is wired in to
 * capture the pre-feature baseline. Results are printed to console.
 *
 * Usage: cd packages/engine && npx tsx bench/persist-normalized.bench.ts
 *
 * Note: This is a standalone script (not a Vitest bench file) because
 * Vitest bench requires a live DB and the test suite is configured to
 * run without one. Run manually when DB is available.
 */

import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/state/schema.js";
import { traces, spans } from "../src/state/schema.js";
import { sql } from "drizzle-orm";
import type { EngineDb } from "../src/state/db.js";
import type { NormalizeResult } from "../src/ingestion/otlp-normalize.js";

const DB_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";
const ITERATIONS = 100;
const SPANS_PER_BATCH = 20;

// ─── Build a synthetic NormalizeResult batch ─────────────────────────────────

function buildSyntheticBatch(batchIdx: number): NormalizeResult {
  const traceId = `bench-trace-${batchIdx.toString().padStart(6, "0")}`;
  // Each batch gets a unique sessionId to avoid the traces.session_id unique constraint
  const sessionId = `bench-session-${batchIdx.toString().padStart(6, "0")}`;
  const projectId = "/bench/project";
  const baseNs = Date.now() * 1_000_000 + batchIdx * 1_000_000_000;

  const tracesMap = new Map<string, Partial<typeof schema.traces.$inferSelect>>();
  const spansOut: Partial<typeof schema.spans.$inferSelect>[] = [];

  tracesMap.set(traceId, {
    traceId,
    sessionId,
    projectId,
    tool: "claude-code",
    startedAt: new Date(baseNs / 1_000_000),
    endedAt: new Date((baseNs + SPANS_PER_BATCH * 100_000_000) / 1_000_000),
    spanCount: SPANS_PER_BATCH,
    attributes: {},
  });

  for (let i = 0; i < SPANS_PER_BATCH; i++) {
    const startNs = BigInt(Math.trunc(baseNs + i * 100_000_000));
    const endNs = BigInt(Math.trunc(baseNs + i * 100_000_000 + 50_000_000));
    spansOut.push({
      spanId: `bench-span-${batchIdx}-${i}`,
      traceId,
      parentSpanId: i === 0 ? null : `bench-span-${batchIdx}-0`,
      name: `tool.use.${i}`,
      startNs,
      endNs,
      durationMs: 50,
      attributes: { "tool.name": "Read", "event.type": "tool_use" },
      eventType: "tool_use",
    });
  }

  return { traces: tracesMap as NormalizeResult["traces"], spans: spansOut };
}

// ─── persistNormalized (copy of server.ts impl, no segmenter) ─────────────────

async function persistNormalized(db: EngineDb, result: NormalizeResult): Promise<void> {
  if (result.traces.size === 0 && result.spans.length === 0) return;

  await db.transaction(async (tx) => {
    for (const trace of result.traces.values()) {
      if (!trace.traceId) continue;
      await tx
        .insert(traces)
        .values({
          traceId: trace.traceId,
          sessionId: trace.sessionId ?? null,
          projectId: trace.projectId ?? null,
          tool: trace.tool ?? null,
          startedAt: trace.startedAt ?? null,
          endedAt: trace.endedAt ?? null,
          durationMs: trace.durationMs ?? null,
          spanCount: trace.spanCount ?? 0,
          attributes: trace.attributes ?? null,
        })
        .onConflictDoUpdate({
          target: traces.traceId,
          set: {
            endedAt: sql`EXCLUDED.ended_at`,
            durationMs: sql`EXCLUDED.duration_ms`,
            spanCount: sql`(SELECT count(*) FROM spans WHERE trace_id = EXCLUDED.trace_id)`,
            attributes: sql`COALESCE(EXCLUDED.attributes, ${traces.attributes})`,
          },
        });
    }

    for (const span of result.spans) {
      if (!span.spanId || !span.traceId || !span.name) continue;
      await tx
        .insert(spans)
        .values({
          spanId: span.spanId,
          traceId: span.traceId,
          parentSpanId: span.parentSpanId ?? null,
          name: span.name,
          startNs: span.startNs ?? null,
          endNs: span.endNs ?? null,
          durationMs: span.durationMs ?? null,
          attributes: span.attributes ?? null,
          eventType: span.eventType ?? null,
          agentName: span.agentName ?? null,
          agentCostTier: span.agentCostTier ?? null,
          taskSubject: span.taskSubject ?? null,
        })
        .onConflictDoNothing();
    }
  });
}

// ─── Percentile helper ────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`[bench] Connecting to ${DB_URL}`);
  const client = postgres(DB_URL);
  const db = drizzle(client, { schema });

  // Warm up: run 5 iterations to prime the connection pool
  console.log("[bench] Warming up (5 iterations)...");
  for (let i = 0; i < 5; i++) {
    const batch = buildSyntheticBatch(9000 + i);
    await persistNormalized(db as unknown as EngineDb, batch);
  }

  // Benchmark: 100 iterations
  console.log(`[bench] Running ${ITERATIONS} iterations (${SPANS_PER_BATCH} spans each)...`);
  const latencies: number[] = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const batch = buildSyntheticBatch(i);
    const t0 = performance.now();
    await persistNormalized(db as unknown as EngineDb, batch);
    latencies.push(performance.now() - t0);
  }

  latencies.sort((a, b) => a - b);

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const p99 = percentile(latencies, 99);

  console.log("\n[bench] persistNormalized() latency (pre-segmenter baseline)");
  console.log(`  p50 = ${p50.toFixed(2)} ms`);
  console.log(`  p95 = ${p95.toFixed(2)} ms`);
  console.log(`  p99 = ${p99.toFixed(2)} ms`);
  console.log(`  min = ${latencies[0].toFixed(2)} ms`);
  console.log(`  max = ${latencies[latencies.length - 1].toFixed(2)} ms`);
  console.log(`\n[bench] BASELINE_P95_MS = ${p95.toFixed(2)}`);
  console.log("[bench] Paste this into .claude/specs/session-auto-split.md frontmatter.");

  await client.end();
}

main().catch((err) => {
  console.error("[bench] Error:", err);
  process.exit(1);
});
