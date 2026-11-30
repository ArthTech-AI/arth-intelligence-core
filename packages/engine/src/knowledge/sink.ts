/**
 * KnowledgeSink — the write-back seam from
 * docs/internal/knowledge-model-and-outputs-ui.md §4.
 *
 * One interface, two halves: `persistStructured()` for typed knowledge rows
 * and (optionally) `writeRepoFiles()` for materializing run artifacts into a
 * repo working copy. The local flow implements both today (cloud_findings
 * write + cloud-writeback-apply); remote sinks — like ArthMemorySink —
 * implement `persistStructured()` only.
 */

import type { FindingsDoc } from "@arth/shared";
import type { patterns, sessionInsights } from "../state/schema.js";

export type PatternRow = typeof patterns.$inferSelect;
export type SessionInsightRow = typeof sessionInsights.$inferSelect;

export interface KnowledgeSinkInput {
  /** Canonical project id (#112): owner/repo slug when known, else basename. */
  projectId: string;
  /** Run that produced the findings (when the input came from a run). */
  runId?: string;
  /** Parsed cloud findings (calibrate KG, run findings sections). */
  findings?: FindingsDoc | null;
  /** Learning-system patterns (repeated failures, decision outcomes). */
  patterns?: PatternRow[];
  /** Session-insight prose — quarantine-only content (F5). */
  insights?: SessionInsightRow[];
}

export interface KnowledgeSinkResult {
  /** Typed items accepted by the structured store. */
  published: number;
  /** Prose items handed to the ingest quarantine. */
  ingested: number;
  /** Items attempted but rejected/unreachable. */
  failed: number;
  /** True when the sink was disabled and did nothing. */
  skipped: boolean;
}

export interface KnowledgeSink {
  readonly name: string;
  /** Persist typed knowledge. MUST be fail-open: log, never throw (F8). */
  persistStructured(input: KnowledgeSinkInput): Promise<KnowledgeSinkResult>;
  /** Materialize run artifacts into a repo working copy (local sinks only). */
  writeRepoFiles?(runId: string): Promise<void>;
}
