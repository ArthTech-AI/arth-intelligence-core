/**
 * publishRunKnowledge — one call per completed run that fans the run's
 * knowledge out to arth-memory through the ArthMemorySink (Phase 2).
 *
 * Loads the project's learning patterns + session insights, maps them with
 * the run's parsed findings, publishes, and records a status snapshot in
 * app_settings (key: arth_memory_status) for the dashboard integrations
 * card. Fail-open end to end: any error logs and resolves; the run and the
 * artifact upload never depend on it (F8).
 */

import { eq, sql } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { appSettings, patterns, sessionInsights } from "../state/schema.js";
import type { FindingsDoc } from "@arth/shared";
import { ArthMemorySink } from "./arth-memory-sink.js";
import { memoryConfigured } from "./config.js";

export const MEMORY_STATUS_KEY = "arth_memory_status";

export interface MemoryStatusSnapshot {
  lastPublishAt: string;
  lastRunId: string | null;
  published: number;
  ingested: number;
  failed: number;
  /** Cumulative items accepted since first attach — the “N items” count. */
  totalItems: number;
  sinkOk: boolean;
}

export async function publishRunKnowledge(
  db: EngineDb,
  opts: { runId: string; projectId: string; findings: FindingsDoc | null },
): Promise<void> {
  if (!memoryConfigured()) return; // unset ⇒ everything off
  try {
    const [projectPatterns, projectInsights] = await Promise.all([
      db.select().from(patterns).where(eq(patterns.projectId, opts.projectId)),
      db.select().from(sessionInsights).where(eq(sessionInsights.projectId, opts.projectId)),
    ]);
    const sink = new ArthMemorySink();
    const result = await sink.persistStructured({
      projectId: opts.projectId,
      runId: opts.runId,
      findings: opts.findings,
      patterns: projectPatterns,
      insights: projectInsights,
    });
    if (result.skipped) return;

    const prevRows = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, MEMORY_STATUS_KEY));
    const prev = prevRows[0]?.value as Partial<MemoryStatusSnapshot> | undefined;
    const snapshot: MemoryStatusSnapshot = {
      lastPublishAt: new Date().toISOString(),
      lastRunId: opts.runId,
      published: result.published,
      ingested: result.ingested,
      failed: result.failed,
      totalItems: (prev?.totalItems ?? 0) + result.published + result.ingested,
      sinkOk: result.failed === 0,
    };
    await db
      .insert(appSettings)
      .values({ key: MEMORY_STATUS_KEY, value: snapshot, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: snapshot, updatedAt: sql`now()` },
      });
  } catch (err) {
    console.error("[arth-memory] publishRunKnowledge failed (run unaffected):", err);
  }
}
