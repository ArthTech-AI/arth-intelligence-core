/**
 * Local Drizzle schema for OTEL traces, spans, and session segments.
 * These tables are populated by the engine's OTLP ingestion endpoint (/v1/traces).
 * They are NOT part of the engine's exported schema (removed in refactor),
 * so we define them locally for the dashboard to query directly.
 */
import {
  pgTable,
  text,
  integer,
  doublePrecision,
  bigint,
  bigserial,
  serial,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ─── Traces (one per Claude Code session) ────────────────────────────────────

export const traces = pgTable("traces", {
  traceId: text("trace_id").primaryKey(),
  sessionId: text("session_id"),
  projectId: text("project_id"),
  userId: text("user_id"),
  tool: text("tool"),
  skillName: text("skill_name"),
  outcome: text("outcome"), // completed | errored | abandoned (written by engine finalizer)
  outcomeSource: text("outcome_source"), // inferred | user_corrected
  errorCount: integer("error_count").notNull().default(0),
  durationMs: integer("duration_ms"),
  spanCount: integer("span_count"),
  agentCount: integer("agent_count"),
  inputTokens: bigint("input_tokens", { mode: "bigint" }),
  outputTokens: bigint("output_tokens", { mode: "bigint" }),
  cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" }),
  cacheWriteTokens: bigint("cache_write_tokens", { mode: "bigint" }),
  model: text("model"),
  costUsd: doublePrecision("cost_usd"),
  costSource: text("cost_source"),
  linesAdded: integer("lines_added"),
  linesRemoved: integer("lines_removed"),
  commitsCount: integer("commits_count"),
  prsCount: integer("prs_count"),
  promptsTotal: integer("prompts_total"),
  lastSpanAt: timestamp("last_span_at"),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  attributes: jsonb("attributes"),
});

// ─── Spans (many per trace) ───────────────────────────────────────────────────

export const spans = pgTable("spans", {
  spanId: text("span_id").primaryKey(),
  traceId: text("trace_id").notNull(),
  parentSpanId: text("parent_span_id"),
  seq: serial("seq"),
  name: text("name").notNull(),
  eventType: text("event_type"),
  agentName: text("agent_name"),
  skillName: text("skill_name"),
  agentCostTier: text("agent_cost_tier"),
  taskSubject: text("task_subject"),
  durationMs: integer("duration_ms"),
  startNs: bigint("start_ns", { mode: "bigint" }),
  endNs: bigint("end_ns", { mode: "bigint" }),
  attributes: jsonb("attributes"),
  // NOTE: statusCode removed to match engine schema. If a span failed,
  // attributes.status.code === 2 per OTLP convention; render from there.
});

// ─── Session Segments (mirror of engine schema) ───────────────────────────────

export const sessionSegments = pgTable("session_segments", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  projectId: text("project_id"),
  segmentIdx: integer("segment_idx").notNull(),
  startedAt: timestamp("started_at").notNull(),
  endedAt: timestamp("ended_at"),
  lastActivityAt: timestamp("last_activity_at").notNull(),
  boundaryReason: text("boundary_reason").notNull(),
  spanCount: integer("span_count").notNull().default(0),
  traceIdsCsv: text("trace_ids_csv"),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  durationMs: integer("duration_ms"),
  dominantSkill: text("dominant_skill"),
  manualOverride: integer("manual_override").notNull().default(0),
  segmentationSource: text("segmentation_source").notNull().default("live"),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
}, (t) => ({
  sessionIdx: uniqueIndex("ssegs_session_idx").on(t.sessionId, t.segmentIdx),
  sessionOpenIdx: uniqueIndex("ssegs_session_open_idx").on(t.sessionId).where(sql`ended_at IS NULL`),
  startedIdx: index("ssegs_started_idx").on(t.startedAt),
  manualIdx: index("ssegs_manual_idx").on(t.sessionId).where(sql`manual_override = 1`),
}));

// ─── OTLP Metrics (mirror of engine schema — read-only) ──────────────────────

export const metrics = pgTable("metrics", {
  id: text("id").primaryKey(),
  metricName: text("metric_name").notNull(),
  unit: text("unit"),
  valueDouble: doublePrecision("value_double"),
  valueInt: bigint("value_int", { mode: "bigint" }),
  timeUnixNano: bigint("time_unix_nano", { mode: "bigint" }).notNull(),
  startTimeUnixNano: bigint("start_time_unix_nano", { mode: "bigint" }),
  serviceName: text("service_name"),
  traceIdAttr: text("trace_id_attr"),
  sessionIdAttr: text("session_id_attr"),
  model: text("model"),
  attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull(),
  attributesHash: text("attributes_hash").notNull(),
  ingestedAt: timestamp("ingested_at", { mode: "date" }).notNull(),
}, (t) => ({
  dedupIdx: uniqueIndex("metrics_dedup_idx").on(t.metricName, t.timeUnixNano, t.attributesHash),
  timeIdx: index("metrics_time_idx").on(t.timeUnixNano),
  traceAttrIdx: index("metrics_trace_attr_idx").on(t.traceIdAttr).where(sql`trace_id_attr IS NOT NULL`),
  serviceTimeIdx: index("metrics_service_time_idx").on(t.serviceName, t.timeUnixNano),
}));

// ─── Turn Cost Facts (CAP — per-turn cost attribution, migration 0010) ────────
// Mirror of engine schema — read-only queries from the dashboard.
// Grain: one row per cost-bearing primitive instance (keyed by span_id).
// Dispatch spans excluded by primitive_type='tool_use_dispatch', NOT by cost=0
// (genuine zero-cost primitives are persisted with cost_source='zero' — EC-4).
// owner_bucket: TK | CC | 3P | UC | DC | ? (always populated — '?' = unresolved).

export const turnCostFacts = pgTable("turn_cost_facts", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  spanId: text("span_id").notNull(),
  traceId: text("trace_id").notNull(),
  sessionId: text("session_id"),
  projectId: text("project_id"),
  primitiveType: text("primitive_type"),
  primitiveQualifiedName: text("primitive_qualified_name"),
  primitiveNamespace: text("primitive_namespace"),
  parentPrimitiveId: text("parent_primitive_id"),
  owner: text("owner"),
  ownerBucket: text("owner_bucket").notNull().default("?"),
  // owner_source: attribution method marker (migration 0011). NULL = historical/unresolved.
  // Values: 'attr' | 'registry' | 'cc_builtin' | 'heuristic' | 'correlated' | 'direct' | 'namespace' | NULL
  ownerSource: text("owner_source"),
  registryVersion: integer("registry_version"),
  model: text("model"),
  modelTier: text("model_tier"),
  inputTok: bigint("input_tok", { mode: "bigint" }).default(sql`0`),
  outputTok: bigint("output_tok", { mode: "bigint" }).default(sql`0`),
  cacheWriteTok: bigint("cache_write_tok", { mode: "bigint" }).default(sql`0`),
  cacheReadTok: bigint("cache_read_tok", { mode: "bigint" }).default(sql`0`),
  costUsd: doublePrecision("cost_usd"),
  costSource: text("cost_source"),
  startUnixNs: bigint("start_unix_ns", { mode: "bigint" }),
  classifiedAt: timestamp("classified_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().default(sql`now()`),
}, (t) => ({
  spanIdUniq: uniqueIndex("tcf_span_id_uniq").on(t.spanId),
  traceIdx: index("tcf_trace_idx").on(t.traceId),
  sessionIdx: index("tcf_session_idx").on(t.sessionId),
  ownerBucketIdx: index("tcf_owner_bucket_idx").on(t.ownerBucket),
  primitiveTypeNameIdx: index("tcf_primitive_type_name_idx").on(t.primitiveType, t.primitiveQualifiedName),
  parentPrimitiveIdx: index("tcf_parent_primitive_idx").on(t.parentPrimitiveId),
  projectIdx: index("tcf_project_idx").on(t.projectId),
  modelTierIdx: index("tcf_model_tier_idx").on(t.modelTier),
  sessionOwnerModelIdx: index("tcf_session_owner_model_idx").on(t.sessionId, t.ownerBucket, t.modelTier),
  classifiedAtIdx: index("tcf_classified_at_idx").on(t.classifiedAt).where(sql`classified_at IS NULL`),
  ownerSourceCorrelatedIdx: index("tcf_owner_source_correlated_idx").on(t.sessionId, t.ownerBucket).where(sql`owner_source = 'correlated'`),
}));

// ─── TypeScript types ─────────────────────────────────────────────────────────

export type TraceRow = typeof traces.$inferSelect;
export type SpanRow = typeof spans.$inferSelect;
export type SessionSegmentRow = typeof sessionSegments.$inferSelect;
export type MetricRow = typeof metrics.$inferSelect;
export type TurnCostFactRow = typeof turnCostFacts.$inferSelect;

/**
 * DB outcome values written by the engine finalizer on Stop/session.response spans.
 * null = finalizer has not yet run (genuine bug — only shown as "Pending" when no
 * lifecycle state applies either).
 */
export type Outcome = "completed" | "errored" | "abandoned" | null;

/**
 * Query-time derived lifecycle state for active / long-idle traces with no outcome.
 * Computed from `now() - lastSpanAt`; NOT stored in the DB.
 */
export type LifecycleState = "live" | "idle" | "stale";

export type CostSource =
  | "native_exact"
  | "expected_but_missing"
  | "not_configured"
  | null;

// ─── Sessions-traces-tree types (mirrored from engine API) ───────────────────
// Used by the dashboard Traces tab to render sessions grouped with their
// segments and constituent traces in a parent→child hierarchy.

export type BoundaryReason =
  | "session_start"
  | "idle_gap"
  | "pr_complete"
  | "context_restart"
  | "session_end"
  | "manual";

export type SegmentationSource = "live" | "backfill" | "manual" | "orchestrate";

/** A trace summary nested inside a segment in the sessions-traces-tree. */
export interface SegmentTraceSummary {
  traceId: string;
  tool: string | null;
  skillName: string | null;
  outcome: string | null;
  durationMs: number | null;
  spanCount: number | null;
  costUsd: number | null;
  startedAt: string | null;  // ISO string (serialized from Date)
  endedAt: string | null;    // ISO string (serialized from Date)
}

/** A segment with its constituent traces, nested inside a session. */
export interface SegmentWithTraces {
  segmentIdx: number;
  startedAt: string;            // ISO string
  endedAt: string | null;       // ISO string, null = open
  boundaryReason: BoundaryReason;
  spanCount: number;
  durationMs: number | null;
  costUsd: number | null;
  dominantSkill: string | null;
  segmentationSource: SegmentationSource;
  manualOverride: boolean;
  traceIds: string[];           // expanded from traceIdsCsv
  traces: SegmentTraceSummary[];
}

/** A session with all its segments and their traces — top-level tree node. */
export interface SessionWithSegmentsAndTraces {
  sessionId: string;
  projectId: string | null;
  /** Customer-friendly project name (from projects.name), null if not joined. */
  projectName: string | null;
  startedAt: string;            // ISO of earliest segment startedAt
  endedAt: string | null;       // ISO of latest segment endedAt; null if any open
  /**
   * Most recent span across any of this session's traces. Used to derive
   * "is this session actually live, or just open-without-Stop?" — without it,
   * any session whose hook never fired session.end shows "Live" forever.
   * ISO string; null if no child trace has a lastSpanAt yet.
   */
  maxLastSpanAt: string | null;
  totalSegments: number;
  totalTraces: number;
  totalSpans: number;
  totalCostUsd: number | null;
  totalDurationMs: number;
  segments: SegmentWithTraces[]; // ordered by segmentIdx ASC
  /** #97: true when ANY segment was written by the orchestrate→OTel bridge. */
  isOrchestrate: boolean;
  /** #97: orchestrate run id if isOrchestrate, for the Hub chip's link target. */
  runId: string | null;
}

/** Response shape for GET /api/sessions-traces-tree */
export interface SessionsTracesTreeResponse {
  sessions: SessionWithSegmentsAndTraces[];
}
