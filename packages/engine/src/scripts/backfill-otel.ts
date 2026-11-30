/**
 * backfill-otel.ts — One-shot idempotent backfill from two sources:
 *   1. spike/captured/*.json — wrapped OTLP payloads from the spike server.
 *   2. /tmp/claude-agents-otel/<session>/spans.jsonl — hook-internal spans.
 *
 * Idempotent by (trace_id, span_id): re-running is a no-op.
 * Run via: pnpm --filter engine backfill:otel
 */

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { createDb } from "../state/db.js";
import { traces, spans } from "../state/schema.js";
import {
  normalizeOtlpBody,
  normalizeHookSpans,
} from "../ingestion/otlp-normalize.js";
import type { NormalizeResult, HookSpanLine, HookRootFile } from "../ingestion/otlp-normalize.js";
import type { EngineDb } from "../state/db.js";
import { sql } from "drizzle-orm";

const DB_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Resolve paths ────────────────────────────────────────────────────────────

// Spike captured dir is relative to arth repo root (2 dirs up from src/scripts)
const REPO_ROOT = resolve(new URL(import.meta.url).pathname, "../../../../..");
const SPIKE_DIR = join(REPO_ROOT, "spike", "captured");
const HOOK_OTEL_DIR = process.env.OTEL_DIR ?? "/tmp/claude-agents-otel";

// ─── DB writes ────────────────────────────────────────────────────────────────

async function persistNormalized(db: EngineDb, result: NormalizeResult): Promise<{ tracesUpserted: number; spansInserted: number }> {
  if (result.traces.size === 0 && result.spans.length === 0) {
    return { tracesUpserted: 0, spansInserted: 0 };
  }

  let spansInserted = 0;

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
            spanCount: sql`${traces.spanCount} + EXCLUDED.span_count`,
            attributes: sql`COALESCE(EXCLUDED.attributes, ${traces.attributes})`,
          },
        });
    }

    for (const span of result.spans) {
      if (!span.spanId || !span.traceId || !span.name) continue;
      const res = await tx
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
      // postgres driver returns rowCount for INSERT
      spansInserted += (res as unknown as { rowCount?: number }).rowCount ?? 0;
    }
  });

  return { tracesUpserted: result.traces.size, spansInserted };
}

// ─── Source 1: Spike captured files ──────────────────────────────────────────

async function backfillSpike(db: EngineDb): Promise<void> {
  if (!existsSync(SPIKE_DIR)) {
    console.log(`[spike] Directory not found: ${SPIKE_DIR} — skipping`);
    return;
  }

  const files = (await readdir(SPIKE_DIR))
    .filter((f) => f.endsWith(".json"))
    .sort();

  let totalTraces = 0;
  let totalSpans = 0;

  for (const file of files) {
    const path = join(SPIKE_DIR, file);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      console.warn(`[spike] Cannot read ${file} — skipping`);
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`[spike] Invalid JSON in ${file} — skipping`);
      continue;
    }

    const capture = parsed._capture as Record<string, unknown> | undefined;
    if (!capture || capture.method !== "POST" || !String(capture.path ?? "").includes("v1/traces")) {
      // Only process POST /v1/traces captures
      continue;
    }

    // The spike envelope wraps the OTLP body in `.payload`
    const body = parsed.payload as Record<string, unknown> | undefined;
    if (!body || !Array.isArray(body.resourceSpans)) {
      continue;
    }

    const result = normalizeOtlpBody(body as Parameters<typeof normalizeOtlpBody>[0]);
    if (result.spans.length === 0) continue;

    const { tracesUpserted, spansInserted } = await persistNormalized(db, result);
    console.log(`[spike] ${file}: traces=${tracesUpserted} spans=${spansInserted}`);
    totalTraces += tracesUpserted;
    totalSpans += spansInserted;
  }

  console.log(`[spike] Total: ${totalTraces} traces, ${totalSpans} spans inserted`);
}

// ─── Source 2: Hook spans.jsonl ───────────────────────────────────────────────

async function backfillHookSpans(db: EngineDb): Promise<void> {
  if (!existsSync(HOOK_OTEL_DIR)) {
    console.log(`[hook] Directory not found: ${HOOK_OTEL_DIR} — skipping`);
    return;
  }

  const sessionDirs = (await readdir(HOOK_OTEL_DIR, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  let totalTraces = 0;
  let totalSpans = 0;
  let sessionCount = 0;

  for (const sessionId of sessionDirs) {
    const sessionDir = join(HOOK_OTEL_DIR, sessionId);
    const spansPath = join(sessionDir, "spans.jsonl");
    const rootPath = join(sessionDir, "root");

    if (!existsSync(spansPath)) continue;

    let spansRaw: string;
    try {
      spansRaw = await readFile(spansPath, "utf8");
    } catch {
      console.warn(`[hook] Cannot read spans for session ${sessionId} — skipping`);
      continue;
    }

    const hookLines: HookSpanLine[] = [];
    for (const line of spansRaw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        hookLines.push({
          name: String(obj.name ?? "unknown"),
          trace_id: String(obj.trace_id ?? ""),
          span_id: String(obj.span_id ?? ""),
          start_ns: Number(obj.start_ns ?? 0),
          end_ns: Number(obj.end_ns ?? 0),
          attrs: (obj.attrs as Record<string, unknown> | undefined) ?? {},
        });
      } catch {
        // Skip malformed lines
      }
    }

    if (hookLines.length === 0) continue;

    // Build root from file if available, otherwise synthesize from first span
    let root: HookRootFile;
    if (existsSync(rootPath)) {
      try {
        const rootRaw = await readFile(rootPath, "utf8");
        root = JSON.parse(rootRaw) as HookRootFile;
      } catch {
        // Fall through to synthetic root
        const firstSpan = hookLines[0];
        const rootTraceId = String(firstSpan.attrs?.["session.root_id"] ?? firstSpan.trace_id);
        const projectDir = String(firstSpan.attrs?.["session.project_dir"] ?? "");
        root = { trace_id: rootTraceId, span_id: firstSpan.span_id, session_id: sessionId, project_dir: projectDir || null };
      }
    } else {
      // Synthesize root from first span's attrs
      const firstSpan = hookLines.find((l) => l.attrs?.["session.root_id"]) ?? hookLines[0];
      const rootTraceId = String(firstSpan?.attrs?.["session.root_id"] ?? firstSpan?.trace_id ?? "");
      const projectDir = String(firstSpan?.attrs?.["session.project_dir"] ?? "");
      root = {
        trace_id: rootTraceId,
        span_id: firstSpan?.span_id ?? "",
        session_id: sessionId,
        project_dir: projectDir || null,
      };
    }

    if (!root.trace_id) {
      console.warn(`[hook] Cannot determine trace_id for session ${sessionId} — skipping`);
      continue;
    }

    const result = normalizeHookSpans(hookLines, root);
    const { tracesUpserted, spansInserted } = await persistNormalized(db, result);
    totalTraces += tracesUpserted;
    totalSpans += spansInserted;
    sessionCount++;
  }

  console.log(`[hook] Processed ${sessionCount} sessions: ${totalTraces} traces, ${totalSpans} spans inserted`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("=== arth OTLP backfill ===");
  console.log(`DB: ${DB_URL}`);
  console.log(`Spike dir: ${SPIKE_DIR}`);
  console.log(`Hook OTEL dir: ${HOOK_OTEL_DIR}`);
  console.log();

  const { db, client } = createDb(DB_URL);

  try {
    await backfillSpike(db);
    console.log();
    await backfillHookSpans(db);
  } finally {
    await client.end();
  }

  console.log("\n=== backfill complete ===");
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
