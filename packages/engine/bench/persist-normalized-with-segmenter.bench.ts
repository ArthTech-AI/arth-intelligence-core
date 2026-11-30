/**
 * Post-impl latency benchmark for persistNormalized() WITH segmenter.
 *
 * Compares against the pre-feature baseline recorded in
 * .claude/specs/session-auto-split.md: baseline_p95_ms = 17.68
 *
 * MERGE GATE: post-impl p95 must be < baseline_p95_ms * 1.05 (±5%).
 * If exceeded, this script exits 1.
 *
 * Usage: cd packages/engine && npx tsx bench/persist-normalized-with-segmenter.bench.ts
 */

import { app } from "../src/server.js";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/state/schema.js";

const DB_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";
const ITERATIONS = 100;
const SPANS_PER_BATCH = 20;

// Baseline p95 from .claude/specs/session-auto-split.md frontmatter
const BASELINE_P95_MS = 17.68;
const TOLERANCE = 0.05; // ±5%
const MAX_ALLOWED_P95_MS = BASELINE_P95_MS * (1 + TOLERANCE);

// ─── Percentile helper ────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ─── Build a synthetic OTLP payload ──────────────────────────────────────────

function buildOtlpPayload(batchIdx: number): object {
  const traceId = `bench-post-${batchIdx.toString().padStart(6, "0")}`;
  const sessionId = `bench-post-session-${batchIdx.toString().padStart(6, "0")}`;
  const baseNs = Date.now() * 1_000_000 + batchIdx * 2_000_000_000;

  const spans = Array.from({ length: SPANS_PER_BATCH }, (_, i) => ({
    traceId,
    spanId: `bench-post-span-${batchIdx}-${i}`,
    parentSpanId: i > 0 ? `bench-post-span-${batchIdx}-0` : undefined,
    name: `tool.use.${i}`,
    startTimeUnixNano: String(baseNs + i * 100_000_000),
    endTimeUnixNano: String(baseNs + i * 100_000_000 + 50_000_000),
    attributes: [
      { key: "event.type", value: { stringValue: "tool_use" } },
      { key: "tool.name", value: { stringValue: "Read" } },
    ],
    status: { code: 1 },
  }));

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-bench" } },
            { key: "session.id", value: { stringValue: sessionId } },
            { key: "project.cwd", value: { stringValue: "/bench/project" } },
          ],
        },
        scopeSpans: [{ spans }],
      },
    ],
  };
}

// ─── Cleanup bench data ───────────────────────────────────────────────────────

async function cleanupBenchData(client: postgres.Sql): Promise<void> {
  await client`DELETE FROM session_segments WHERE session_id LIKE 'bench-post-session-%'`;
  await client`DELETE FROM spans WHERE span_id LIKE 'bench-post-span-%'`;
  await client`DELETE FROM traces WHERE trace_id LIKE 'bench-post-%'`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`[bench-post] Connecting to ${DB_URL}`);
  const client = postgres(DB_URL);

  try {
    // Warm up: 5 iterations
    console.log("[bench-post] Warming up (5 iterations)...");
    for (let i = 0; i < 5; i++) {
      const payload = buildOtlpPayload(9000 + i);
      await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    // Benchmark: ITERATIONS iterations
    console.log(`[bench-post] Running ${ITERATIONS} iterations (${SPANS_PER_BATCH} spans each)...`);
    const latencies: number[] = [];

    for (let i = 0; i < ITERATIONS; i++) {
      const payload = buildOtlpPayload(i);
      const t0 = performance.now();
      const res = await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const elapsed = performance.now() - t0;
      if (res.status !== 202) {
        console.error(`[bench-post] Unexpected status ${res.status} on iteration ${i}`);
      }
      latencies.push(elapsed);
    }

    latencies.sort((a, b) => a - b);

    const p50 = percentile(latencies, 50);
    const p95 = percentile(latencies, 95);
    const p99 = percentile(latencies, 99);

    console.log("\n[bench-post] persistNormalized() + segmenter latency (post-impl)");
    console.log(`  p50 = ${p50.toFixed(2)} ms`);
    console.log(`  p95 = ${p95.toFixed(2)} ms`);
    console.log(`  p99 = ${p99.toFixed(2)} ms`);
    console.log(`  min = ${latencies[0].toFixed(2)} ms`);
    console.log(`  max = ${latencies[latencies.length - 1].toFixed(2)} ms`);
    console.log();
    console.log(`[bench-post] Baseline p95     = ${BASELINE_P95_MS.toFixed(2)} ms`);
    console.log(`[bench-post] Max allowed p95  = ${MAX_ALLOWED_P95_MS.toFixed(2)} ms  (baseline +5%)`);
    console.log(`[bench-post] Post-impl p95    = ${p95.toFixed(2)} ms`);

    if (p95 > MAX_ALLOWED_P95_MS) {
      console.error(
        `\n[bench-post] FAIL: p95 ${p95.toFixed(2)}ms exceeds baseline+5% limit (${MAX_ALLOWED_P95_MS.toFixed(2)}ms)`,
      );
      console.error("[bench-post] This is a MERGE GATE failure. Investigate segmenter performance.");
      process.exit(1);
    } else {
      console.log(`\n[bench-post] PASS: p95 within ±5% of baseline. Delta = ${(p95 - BASELINE_P95_MS).toFixed(2)}ms`);
    }
  } finally {
    await cleanupBenchData(client);
    await client.end();
  }
}

main().catch((err) => {
  console.error("[bench-post] Error:", err);
  process.exit(1);
});
