import { pgTable, text, integer, doublePrecision, bigint, bigserial, serial, boolean, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ─── Projects ─────────────────────────────────────────────────────────────────

export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  path: text("path").notNull(),
  gitRemote: text("git_remote"),
  config: text("config").notNull(), // JSON string of ArthProjectConfig
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── Sessions ─────────────────────────────────────────────────────────────────
// Table name: sessions_v1 (DB was initialized with _v1 suffix; schema must match)

export const sessions = pgTable("sessions_v1", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id),
  tool: text("tool").notNull(),
  status: text("status").notNull(), // active | idle | completed | errored
  pid: integer("pid"),
  startedAt: text("started_at").notNull(),
  endedAt: text("ended_at"),
  totalCost: doublePrecision("total_cost").default(0),
  // Additive column (migration 0003_orchestrate_runs.sql): links SDK-spawned sessions to their run.
  // Terminal Claude Code sessions leave this NULL (backward compat).
  runId: text("run_id"),                                              // → runs.id (FK enforced in migration)
}, (t) => ({
  // Partial index: avoids index bloat for terminal sessions where run_id is NULL.
  // Added by migration 0003_orchestrate_runs.sql; declared here so db:push creates it on fresh installs.
  runIdx: index("sessions_run_idx").on(t.runId).where(sql`run_id IS NOT NULL`),
}));

// ─── Agents ───────────────────────────────────────────────────────────────────

export const agents = pgTable("agents_v1", {
  id: text("id").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => sessions.id),
  name: text("name").notNull(),
  model: text("model").notNull(),
  role: text("role").notNull(),
  status: text("status").notNull(), // spawning | running | idle | completed | errored
  cost: doublePrecision("cost").notNull().default(0),
  startedAt: text("started_at").notNull(),
  endedAt: text("ended_at"),
});

// ─── Events ───────────────────────────────────────────────────────────────────

export const events = pgTable("events_v1", {
  id: text("id").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => sessions.id),
  agentId: text("agent_id"),
  type: text("type").notNull(),
  data: text("data").notNull(), // JSON string
  timestamp: text("timestamp").notNull(),
});

// ─── Patterns (Learning System) ───────────────────────────────────────────────

export const patterns = pgTable("patterns", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  type: text("type").notNull(), // tool_preference | risk_pattern | quality_outcome | cost_insight | decision_outcome
  trigger: text("trigger").notNull(),
  outcome: text("outcome").notNull(),
  confidence: doublePrecision("confidence").notNull().default(0.5),
  count: integer("count").notNull().default(1),
  lastSeen: text("last_seen").notNull(),
  createdAt: text("created_at").notNull(),
});

// ─── Tool Scores (Intelligence System) ───────────────────────────────────────

export const toolScores = pgTable("tool_scores_v1", {
  id: text("id").primaryKey(),
  tool: text("tool").notNull(),              // claude-code | codex-cli | gemini-cli | cursor | kiro
  taskType: text("task_type").notNull(),      // planning | implementation | testing | code-review | pr-creation | research | refactoring
  projectId: text("project_id"),              // null = global
  successCount: integer("success_count").notNull().default(0),
  failCount: integer("fail_count").notNull().default(0),
  revertCount: integer("revert_count").notNull().default(0),
  avgCostUsd: doublePrecision("avg_cost_usd").notNull().default(0),
  avgDurationSecs: doublePrecision("avg_duration_secs").notNull().default(0),
  qualityScore: doublePrecision("quality_score").notNull().default(0.5),  // 0-1, computed from success/fail/revert
  gatePassRate: doublePrecision("gate_pass_rate").notNull().default(0),    // % of quality gates passed
  totalRuns: integer("total_runs").notNull().default(0),
  lastUsed: text("last_used").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── Agent Scores ─────────────────────────────────────────────────────────────

export const agentScores = pgTable("agent_scores_v1", {
  id: text("id").primaryKey(),
  agentName: text("agent_name").notNull(),       // e.g. "architect", "qa", "frontend"
  taskType: text("task_type").notNull(),          // planning | implementation | testing | ...
  projectId: text("project_id"),                  // null = global
  successCount: integer("success_count").notNull().default(0),
  failCount: integer("fail_count").notNull().default(0),
  revertCount: integer("revert_count").notNull().default(0),
  avgCostUsd: doublePrecision("avg_cost_usd").notNull().default(0),
  avgDurationSecs: doublePrecision("avg_duration_secs").notNull().default(0),
  qualityScore: doublePrecision("quality_score").notNull().default(0.5),
  gatePassRate: doublePrecision("gate_pass_rate").notNull().default(0),
  totalRuns: integer("total_runs").notNull().default(0),
  lastUsed: text("last_used").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── Skill Scores ─────────────────────────────────────────────────────────────

export const skillScores = pgTable("skill_scores_v1", {
  id: text("id").primaryKey(),
  skillName: text("skill_name").notNull(),        // e.g. "qa", "pr", "planning"
  mode: text("mode").notNull().default("guided"), // guided | autopilot
  taskType: text("task_type").notNull(),
  projectId: text("project_id"),                  // null = global
  successCount: integer("success_count").notNull().default(0),
  failCount: integer("fail_count").notNull().default(0),
  qualityScore: doublePrecision("quality_score").notNull().default(0.5),
  totalRuns: integer("total_runs").notNull().default(0),
  lastUsed: text("last_used").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── Session Facets (Outcome / Friction / Satisfaction) ─────────────────────

export const sessionFacets = pgTable("session_facets_v1", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),        // Claude Code session UUID
  projectId: text("project_id"),
  outcome: text("outcome").notNull(),             // fully_achieved | mostly_achieved | partially_achieved | not_achieved
  sessionType: text("session_type").notNull(),    // single_task | multi_task | exploratory | headless
  claudeHelpfulness: text("claude_helpfulness").notNull(),
  briefSummary: text("brief_summary"),
  underlyingGoal: text("underlying_goal"),
  primarySuccess: text("primary_success"),
  goalCategories: text("goal_categories").notNull(),    // JSON Record<string, number>
  frictionCounts: text("friction_counts").notNull(),    // JSON Record<string, number>
  satisfactionCounts: text("satisfaction_counts"),       // JSON Record<string, number>
  ingestedAt: text("ingested_at").notNull(),
});

// ─── Hook Scores ─────────────────────────────────────────────────────────────

export const hookScores = pgTable("hook_scores_v1", {
  id: text("id").primaryKey(),
  hookName: text("hook_name").notNull(),
  projectId: text("project_id"),
  sessionsPresent: integer("sessions_present").notNull().default(0),
  sessionsAbsent: integer("sessions_absent").notNull().default(0),
  successWithHook: integer("success_with_hook").notNull().default(0),
  successWithoutHook: integer("success_without_hook").notNull().default(0),
  effectivenessScore: doublePrecision("effectiveness_score").notNull().default(0),
  totalRuns: integer("total_runs").notNull().default(0),
  lastUsed: text("last_used").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── Session Insights (Intelligence Engine) ─────────────────────────────────

export const sessionInsights = pgTable("session_insights_v1", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  insightType: text("insight_type").notNull(),     // skill_sequence | agent_effectiveness | hook_value | cost_efficiency | behavior_pattern
  category: text("category").notNull(),            // toolkit | workflow | cost | quality | behavior
  title: text("title").notNull(),
  description: text("description").notNull(),
  metric: text("metric").notNull(),                // JSON — { value, unit, comparison?, delta? }
  confidence: doublePrecision("confidence").notNull().default(0.5), // 0-1
  dataPoints: integer("data_points").notNull().default(0),
  actionable: integer("actionable").notNull().default(1), // 0 or 1
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ─── OTEL Traces (one per session/trace) ─────────────────────────────────────
// Schema mirrors the existing DB table (created by the dashboard neon agent).
// The dashboard's local traces-schema.ts copy is deleted; it imports from here.

export const traces = pgTable("traces", {
  traceId: text("trace_id").primaryKey(),
  sessionId: text("session_id"),
  projectId: text("project_id"),
  userId: text("user_id"),
  tool: text("tool"),
  skillName: text("skill_name"),
  outcome: text("outcome"),              // completed | errored | abandoned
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
  costSource: text("cost_source"),       // native_exact | expected_but_missing | not_configured
  linesAdded: integer("lines_added"),
  linesRemoved: integer("lines_removed"),
  commitsCount: integer("commits_count"),
  prsCount: integer("prs_count"),
  promptsTotal: integer("prompts_total"),
  promptsSkill: integer("prompts_skill"),
  promptsFreeform: integer("prompts_freeform"),
  lastSpanAt: timestamp("last_span_at", { mode: "date" }),
  startedAt: timestamp("started_at", { mode: "date" }),
  endedAt: timestamp("ended_at", { mode: "date" }),
  attributes: jsonb("attributes").$type<Record<string, unknown>>(),
});

// ─── OTEL Spans (many per trace) ─────────────────────────────────────────────

export const spans = pgTable("spans", {
  spanId: text("span_id").primaryKey(),
  traceId: text("trace_id").notNull().references(() => traces.traceId, { onDelete: "cascade" }),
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
  attributes: jsonb("attributes").$type<Record<string, unknown>>(),
}, (t) => ({
  traceIdIdx: index("spans_trace_id_idx").on(t.traceId),
}));

// ─── Session Segments ─────────────────────────────────────────────────────────
// Logical work-unit splits of a long Claude Code session, based on idle gaps,
// workflow completions, or manual user edits. Does NOT mutate spans/traces.

export const sessionSegments = pgTable("session_segments", {
  id: text("id").primaryKey(),                           // ulid
  sessionId: text("session_id").notNull(),
  projectId: text("project_id"),
  segmentIdx: integer("segment_idx").notNull(),          // 0-based per session
  startedAt: timestamp("started_at", { mode: "date" }).notNull(),
  endedAt: timestamp("ended_at", { mode: "date" }),      // null = open
  lastActivityAt: timestamp("last_activity_at", { mode: "date" }).notNull(),
  boundaryReason: text("boundary_reason").notNull(),     // session_start | idle_gap | pr_complete | context_restart | manual
  spanCount: integer("span_count").notNull().default(0),
  traceIdsCsv: text("trace_ids_csv"),                    // CSV of origin trace_ids (EC-6)
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  durationMs: integer("duration_ms"),
  dominantSkill: text("dominant_skill"),
  manualOverride: integer("manual_override").notNull().default(0),  // 0/1, boundary-scoped
  segmentationSource: text("segmentation_source").notNull().default("live"),  // live | backfill | manual
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
}, (t) => ({
  // UNIQUE: prevents duplicate segment_idx per session under concurrent ingest (red-team ATTACK-3)
  sessionIdx: uniqueIndex("ssegs_session_idx").on(t.sessionId, t.segmentIdx),
  // UNIQUE PARTIAL: at most one open segment per session — second insert with ended_at IS NULL hits this constraint
  sessionOpenIdx: uniqueIndex("ssegs_session_open_idx").on(t.sessionId).where(sql`ended_at IS NULL`),
  startedIdx: index("ssegs_started_idx").on(t.startedAt),
  manualIdx: index("ssegs_manual_idx").on(t.sessionId).where(sql`manual_override = 1`),
}));

// ─── Session-watcher offsets (no-toolkit DAG synthesis) ──────────────────────
// Tracks how many bytes of each Claude Code session JSONL have been processed by
// the session-watcher, so re-scans skip already-emitted prefixes. One row per
// JSONL file. Append-only on the file side, so byte offset is enough.

export const sessionWatcherOffsets = pgTable("session_watcher_offsets", {
  filePath: text("file_path").primaryKey(),                       // absolute path inside container
  sessionId: text("session_id").notNull(),
  byteOffset: bigint("byte_offset", { mode: "bigint" }).notNull().default(sql`0`),
  lastSeenAt: timestamp("last_seen_at", { mode: "date" }).notNull(),
  // 'pending' | 'emitting' | 'done' | 'skipped_toolkit_owns'
  status: text("status").notNull().default("pending"),
}, (t) => ({
  sessionIdx: index("session_watcher_offsets_session_idx").on(t.sessionId),
}));

// ─── OTLP Metrics (raw data points — hybrid storage) ─────────────────────────
// One row per OTLP data point. Cost denormalized into traces.costUsd at ingest.
// Idempotency: composite unique index on (metric_name, time_unix_nano, attributes_hash).

export const metrics = pgTable("metrics", {
  id: text("id").primaryKey(),                                    // ulid / uuid
  metricName: text("metric_name").notNull(),                      // 'claude_code.cost.usage' | etc.
  unit: text("unit"),                                             // 'USD' | '{token}' | etc.
  valueDouble: doublePrecision("value_double"),
  valueInt: bigint("value_int", { mode: "bigint" }),
  timeUnixNano: bigint("time_unix_nano", { mode: "bigint" }).notNull(),
  startTimeUnixNano: bigint("start_time_unix_nano", { mode: "bigint" }),
  serviceName: text("service_name"),                              // resource.service.name
  traceIdAttr: text("trace_id_attr"),                             // from attribute (fast-path correlation)
  sessionIdAttr: text("session_id_attr"),
  model: text("model"),                                           // gen_ai.request.model | model
  attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull(),
  attributesHash: text("attributes_hash").notNull(),              // sha1(canonical(attrs)) — idempotency
  ingestedAt: timestamp("ingested_at", { mode: "date" }).notNull(),
}, (t) => ({
  // Idempotency: re-POSTing the same metric is a no-op
  dedupIdx: uniqueIndex("metrics_dedup_idx").on(t.metricName, t.timeUnixNano, t.attributesHash),
  // Time-window correlation query (fallback path)
  timeIdx: index("metrics_time_idx").on(t.timeUnixNano),
  // TraceId fast-path correlation (partial — only rows that have the attribute)
  traceAttrIdx: index("metrics_trace_attr_idx").on(t.traceIdAttr).where(sql`trace_id_attr IS NOT NULL`),
  // Per-trace cost endpoint reverse lookup
  serviceTimeIdx: index("metrics_service_time_idx").on(t.serviceName, t.timeUnixNano),
}));

// ─── Orchestrate Runs ─────────────────────────────────────────────────────────
// Phase state machine for SDK-driven multi-skill runs.
// AD-7: runs live inside the engine process; no new ports.

export const runs = pgTable("runs", {
  id: text("id").primaryKey(),                                       // ULID with prefix run_
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  goal: text("goal").notNull(),                                       // max 8000 chars (CHECK in migration)
  status: text("status").notNull(),                                   // queued|planning|running|paused|awaiting_user|awaiting_gate|completed|failed|cancelled
  harness: text("harness").notNull().default("claude-code"),
  currentPhaseId: text("current_phase_id"),                          // FK to run_phases (self-referential; set after first phase insert)
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
  replannedFrom: text("replanned_from"),                             // → runs.id (self-ref; no FK to avoid circular dep at DDL time)
  shipGateConfirmed: boolean("ship_gate_confirmed").notNull().default(false),
  shipGateLockedAt: timestamp("ship_gate_locked_at", { mode: "date" }),   // set during git push (EC-H)
  costUsd: doublePrecision("cost_usd").default(0),
  idempotencyKey: text("idempotency_key"),                           // UNIQUE — prevents EC-11 double-click
  startedAt: timestamp("started_at", { mode: "date" }),
  endedAt: timestamp("ended_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
}, (t) => ({
  // Standard composite query index
  projectStatusIdx: index("runs_project_status_idx").on(t.projectId, t.status),
  // Partial unique: at most one active run per project — predicate matches API check exactly (DA TOCTOU fix)
  projectActiveUniq: uniqueIndex("runs_project_active_uniq")
    .on(t.projectId)
    .where(sql`status IN ('queued','planning','running','paused','awaiting_user','awaiting_gate')`),
  // Idempotency key uniqueness (when present)
  idempotencyKeyUniq: uniqueIndex("runs_idempotency_key_uniq")
    .on(t.idempotencyKey)
    .where(sql`idempotency_key IS NOT NULL`),
}));

// ─── Run Phases ───────────────────────────────────────────────────────────────

export const runPhases = pgTable("run_phases", {
  id: text("id").primaryKey(),                                        // ULID
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  phase: text("phase").notNull(),                                     // planning|implement|qa|review_pr|ship
  phaseIdx: integer("phase_idx").notNull(),                           // monotonic; retry increments (DS-5)
  status: text("status").notNull(),                                   // pending|running|awaiting_gate|awaiting_input|completed|failed|skipped
  gateType: text("gate_type"),                                        // plan_approval|ship_confirmation
  gateState: text("gate_state"),                                      // requested|approved|rejected
  sessionId: text("session_id"),                                      // → sessions.id (nullable; set when SDK spawns)
  flags: jsonb("flags").$type<string[]>().notNull().default(sql`'[]'`),
  startedAt: timestamp("started_at", { mode: "date" }),
  endedAt: timestamp("ended_at", { mode: "date" }),
  costUsd: doublePrecision("cost_usd").default(0),
  summary: text("summary"),
  latestNarratorText: text("latest_narrator_text"),                  // DS-2: denormalized for strip widget
  narratorUpdatedAt: timestamp("narrator_updated_at", { mode: "date" }),
  injectionCount: integer("injection_count").notNull().default(0),   // rate-limit enforcement (max 20/run)
  // Default uses sql`0` instead of BigInt(0) — drizzle-kit db:push tries to
  // JSON.stringify column defaults for the schema diff and JSON.stringify
  // throws TypeError on BigInt. sql literal is opaque to the serializer and
  // produces the same SQL `DEFAULT 0` either way.
  outputBytes: bigint("output_bytes", { mode: "bigint" }).notNull().default(sql`0`), // EC-B cap (50MB)
  report: jsonb("report").$type<Record<string, unknown>>(),           // #91: phase artifact summary (PhaseReport)
}, (t) => ({
  // At most one row per (run, phase_idx) — prevents duplicate phase rows
  runIdxUniq: uniqueIndex("run_phases_run_idx_uniq").on(t.runId, t.phaseIdx),
  // Reverse lookup when session_id is known
  sessionIdx: index("run_phases_session_idx").on(t.sessionId).where(sql`session_id IS NOT NULL`),
}));

// ─── Run Questions ────────────────────────────────────────────────────────────

export const runQuestions = pgTable("run_questions", {
  id: text("id").primaryKey(),                                        // ULID
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  phaseId: text("phase_id")
    .notNull()
    .references(() => runPhases.id, { onDelete: "cascade" }),
  question: text("question").notNull(),                               // max 4000 chars (CHECK in migration)
  choices: jsonb("choices").$type<string[]>(),
  defaultChoice: text("default_choice"),
  multiSelect: boolean("multi_select"),                               // toolkit AskUserQuestion multiSelect — pick several
  status: text("status").notNull(),                                   // open|answered|expired|superseded
  answer: text("answer"),                                             // sanitized for NUL bytes / non-UTF-8
  askedAt: timestamp("asked_at", { mode: "date" }).notNull(),
  answeredAt: timestamp("answered_at", { mode: "date" }),
  expiresAt: timestamp("expires_at", { mode: "date" }),
}, (t) => ({
  // Fast lookup for EC-F idempotency check (open questions for a run)
  runStatusIdx: index("run_questions_run_status_idx").on(t.runId, t.status),
}));

// ─── Run Narration ────────────────────────────────────────────────────────────
// Kept as full audit table (user override — DA proposed lifting to run_phases column only).

export const runNarration = pgTable("run_narration", {
  id: text("id").primaryKey(),                                        // ULID
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  phaseId: text("phase_id")
    .references(() => runPhases.id, { onDelete: "cascade" }),
  // DS-15: kind includes 'auxiliary' for ad-hoc extra-check agent findings
  kind: text("kind").notNull(),                                       // mode_line|ladder|escalation|narrator|system|error|inject_ack|resync_marker|auxiliary
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  seq: bigserial("seq", { mode: "bigint" }),                         // monotonic per DB; partitioning key
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => ({
  // Primary read path: ordered narration for a run
  runSeqIdx: index("run_narration_run_seq_idx").on(t.runId, t.seq),
}));

// ─── Run Phase Anomalies (EC-G: project_id consistency monitor) ───────────────

export const runPhaseAnomalies = pgTable("run_phase_anomalies", {
  id: text("id").primaryKey(),                                        // ULID
  runId: text("run_id").notNull(),                                    // denormalized — no FK so anomaly row survives run deletion
  sessionId: text("session_id").notNull(),
  runProjectId: text("run_project_id").notNull(),
  sessionProjectId: text("session_project_id").notNull(),
  detectedAt: timestamp("detected_at", { mode: "date" }).notNull(),
});

// ─── Ask-Arth Threads (DS-13: meta-agent Q&A side panel) ─────────────────────

export const runAskArthThreads = pgTable("run_ask_arth_threads", {
  id: text("id").primaryKey(),                                        // ULID
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => ({
  runIdx: index("run_ask_arth_threads_run_idx").on(t.runId),
}));

// ─── Ask-Arth Messages (DS-13) ───────────────────────────────────────────────

export const runAskArthMessages = pgTable("run_ask_arth_messages", {
  id: text("id").primaryKey(),                                        // ULID
  threadId: text("thread_id")
    .notNull()
    .references(() => runAskArthThreads.id, { onDelete: "cascade" }),
  role: text("role").notNull(),                                       // user|assistant|system
  content: text("content").notNull(),
  toolCalls: jsonb("tool_calls").$type<Record<string, unknown>[]>(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => ({
  // Primary read path: thread messages in order
  threadCreatedIdx: index("run_ask_arth_messages_thread_created_idx").on(t.threadId, t.createdAt),
}));

// ─── Sessions — run_id additive column ───────────────────────────────────────
// NOTE: The sessions table is declared above without run_id. The column is
// added via migration 0003_orchestrate_runs.sql (ALTER TABLE sessions ADD COLUMN).
// This Drizzle declaration adds the TypeScript type; it is not used by db:push
// to create the column (migration is manual / sequential).
// The declaration below is a COMPANION type export only — the actual table
// declaration with run_id is in the sessions pgTable above once the migration runs.
// We export the FK reference type here for use in joins.

// ─── Run Security Events (audit log — EC-A, EC-H, inject, confirm-ship, override) ─────────────
// Records security-relevant events so the audit trail can be reviewed.
// event_type: 'inject_submitted' | 'ship_gate_attempted' | 'role_deviation_detected' | 'override_accepted'

export const runSecurityEvents = pgTable("run_security_events", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => ({
  runIdx: index("run_security_events_run_id_idx").on(t.runId),
  eventTypeIdx: index("run_security_events_event_type_idx").on(t.eventType),
  // 0007: time-range queries on the audit log
  createdAtIdx: index("run_security_events_created_at_idx").on(t.createdAt),
}));

// ─── Turn Cost Facts (CAP — per-turn cost attribution, migration 0010) ────────
// Grain: one row per cost-bearing primitive instance (keyed by span_id).
// Dispatch spans excluded by primitive_type='tool_use_dispatch', NOT by cost=0
// (genuine zero-cost primitives are persisted with cost_source='zero' — EC-4).
// owner_bucket: TK | CC | 3P | UC | DC | ? (always populated — '?' = unresolved).
// DC = "Direct conversation" — genuine model turn with cost but no skill/agent signal (naked prompting).
// Two cache token columns because cache_creation (cacheWrite rate) and
// cache_read_input (cacheRead rate) have different $/M rates (DA#4).
// Default for bigint columns uses sql`0` (not BigInt(0)) — drizzle-kit db:push
// JSON.stringify throws TypeError on BigInt literal (see runPhases.outputBytes).

export const turnCostFacts = pgTable("turn_cost_facts", {
  // BIGSERIAL PK — surrogate key; span_id carries the business dedup key
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  // Grain key: one fact row per span (UNIQUE enforced by tcf_span_id_uniq index)
  spanId: text("span_id").notNull(),
  traceId: text("trace_id").notNull().references(() => traces.traceId, { onDelete: "cascade" }),
  sessionId: text("session_id"),
  projectId: text("project_id"),
  // Primitive classification
  primitiveType: text("primitive_type"),          // skill | agent | tool | workflow | turn | tool_use_dispatch
  primitiveQualifiedName: text("primitive_qualified_name"),  // e.g. "prime:autopilot"
  primitiveNamespace: text("primitive_namespace"),           // e.g. "prime"
  parentPrimitiveId: text("parent_primitive_id"), // nearest Agent/Task ancestor span_id (DA#1 self-join)
  // Owner attribution
  owner: text("owner"),                           // nullable — NULL = unresolved before classifier runs
  ownerBucket: text("owner_bucket").notNull().default("?"), // TK | CC | 3P | UC | DC | ?
  registryVersion: integer("registry_version"),   // vendored registry version at classify time
  // Model + cost (per-turn, un-collapsed — core CAP fix)
  model: text("model"),
  modelTier: text("model_tier"),                  // opus | sonnet | haiku | codex-1 | gemini-* | custom
  // Token columns — bigint mode:"bigint" matches spans/traces convention.
  // Default sql`0` avoids BigInt serialization error in drizzle-kit db:push.
  inputTok: bigint("input_tok", { mode: "bigint" }).default(sql`0`),
  outputTok: bigint("output_tok", { mode: "bigint" }).default(sql`0`),
  cacheWriteTok: bigint("cache_write_tok", { mode: "bigint" }).default(sql`0`), // cache_creation rate
  cacheReadTok: bigint("cache_read_tok", { mode: "bigint" }).default(sql`0`),   // cache_read rate
  costUsd: doublePrecision("cost_usd"),
  costSource: text("cost_source"),                // split_static | native_exact | zero | hook_inferred | expected_but_missing
  startUnixNs: bigint("start_unix_ns", { mode: "bigint" }),
  // owner_source: attribution method marker (migration 0011). NULL = historical/unresolved.
  // Values: 'attr' (Tier-1) | 'registry' (Tier-2) | 'cc_builtin' (Tier-3) | 'heuristic' (Tier-4 UC)
  //       | 'correlated' (Tier-3.5 active-skill inheritance, #132)
  //       | 'direct' (Tier-4.5 DC — naked prompting, model+cost but no skill/agent) | NULL ('?')
  ownerSource: text("owner_source"),
  // classified_at: NULL until classify-owner.ts runs; used as the "not yet classified" gate (DA#2)
  classifiedAt: timestamp("classified_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().default(sql`now()`),
}, (t) => ({
  // UNIQUE on span_id — grain constraint; upsert target for re-ingest (DA#3)
  spanIdUniq: uniqueIndex("tcf_span_id_uniq").on(t.spanId),
  // Single-column lookup indexes
  traceIdx: index("tcf_trace_idx").on(t.traceId),
  sessionIdx: index("tcf_session_idx").on(t.sessionId),
  ownerBucketIdx: index("tcf_owner_bucket_idx").on(t.ownerBucket),
  primitiveTypeNameIdx: index("tcf_primitive_type_name_idx").on(t.primitiveType, t.primitiveQualifiedName),
  parentPrimitiveIdx: index("tcf_parent_primitive_idx").on(t.parentPrimitiveId),
  projectIdx: index("tcf_project_idx").on(t.projectId),
  modelTierIdx: index("tcf_model_tier_idx").on(t.modelTier),
  // Composite: primary cross-tab query (session × owner × model) — EC-10
  sessionOwnerModelIdx: index("tcf_session_owner_model_idx").on(t.sessionId, t.ownerBucket, t.modelTier),
  // Partial index for unclassified rows — used by the classify-owner enrichment job (DA#2)
  classifiedAtIdx: index("tcf_classified_at_idx").on(t.classifiedAt).where(sql`classified_at IS NULL`),
  // Partial index for correlated rows — dashboard "via active skill" split query (0011)
  ownerSourceCorrelatedIdx: index("tcf_owner_source_correlated_idx").on(t.sessionId, t.ownerBucket).where(sql`owner_source = 'correlated'`),
}));

// ─── Cloud Findings (cloud calibrate / planning artifacts) ────────────────────
// One row per cloud run, holding the raw uploaded artifacts (path → content) and
// the structured parse the findings UI renders. Additive — never altered by the
// Intelligence path; only written by the cloud-runs artifact route.

export const cloudFindings = pgTable("cloud_findings", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),                                      // cloud-calibrate | cloud-planning
  artifacts: jsonb("artifacts").$type<Record<string, string>>().notNull(),  // raw path → content
  parsed: jsonb("parsed").$type<Record<string, unknown>>().notNull(),       // structured FindingsDoc
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => ({
  // One findings row per run (upsert target).
  runUniq: uniqueIndex("cloud_findings_run_uniq").on(t.runId),
}));

// ─── Evaluation evidence ────────────────────────────────────────────────────
// Immutable, project-scoped terminal attempts imported from the Toolkit's
// Evaluation Attempt v1 stream. The normalized columns make reports cheap;
// payload preserves the signed-at-source evidence shape for audit/export.
export const evaluationAttempts = pgTable("evaluation_attempts", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  attemptId: text("attempt_id").notNull(),
  evaluationId: text("evaluation_id").notNull(),
  taskId: text("task_id").notNull(),
  taskSet: text("task_set").notNull(),
  taskFamily: text("task_family"),
  labelSource: text("label_source").notNull(),
  comparisonArm: text("comparison_arm").notNull(),
  harness: text("harness").notNull(),
  modelReported: text("model_reported"),
  status: text("status").notNull(),
  verified: boolean("verified").notNull(),
  gatesPassed: boolean("gates_passed"),
  effectiveCostUsd: doublePrecision("effective_cost_usd"),
  wallClockMs: integer("wall_clock_ms"),
  emittedAt: text("emitted_at").notNull(),
  ingestedAt: timestamp("ingested_at", { mode: "date" }).notNull().default(sql`now()`),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
}, (t) => ({
  projectAttemptUniq: uniqueIndex("evaluation_attempts_project_attempt_uniq").on(t.projectId, t.attemptId),
  projectEvaluationIdx: index("evaluation_attempts_project_evaluation_idx").on(t.projectId, t.evaluationId),
  projectArmIdx: index("evaluation_attempts_project_arm_idx").on(t.projectId, t.comparisonArm),
}));

// Append-only, operator-attested delivery evidence for an immutable evaluation
// attempt.  This deliberately lives beside (rather than inside) the attempt
// payload: importing an outcome must never rewrite the result observed at run
// time.  A unique attempt link makes retries idempotent and prevents a single
// benchmark cell from being counted as several production outcomes.
export const evaluationOutcomes = pgTable("evaluation_outcomes", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  attemptId: text("attempt_id").notNull(),
  outcome: text("outcome").notNull(), // merged | rework_required | reverted | abandoned
  evidenceUrl: text("evidence_url"), // PR/CI URL; optional so self-hosted Git is supported
  evidenceSha: text("evidence_sha"), // merge/commit SHA, never source content
  observedAt: text("observed_at").notNull(),
  attestedBy: text("attested_by").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().default(sql`now()`),
}, (t) => ({
  projectAttemptUniq: uniqueIndex("evaluation_outcomes_project_attempt_uniq").on(t.projectId, t.attemptId),
  projectOutcomeIdx: index("evaluation_outcomes_project_outcome_idx").on(t.projectId, t.outcome),
}));

// ─── App settings (key/value) ───────────────────────────────────────────────
// Small KV store for runtime-toggleable engine behaviour the dashboard can flip
// without a redeploy (engine + dashboard share this DB). First use:
// `native_autotag_enabled` — gates native-OTEL auto-experiment tagging (OFF by
// default; turned on from the /experiments UI).
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().default(sql`now()`),
});

// ─── TypeScript types ─────────────────────────────────────────────────────────

export type AppSettingRow = typeof appSettings.$inferSelect;

export type TraceRow = typeof traces.$inferSelect;
export type SpanRow = typeof spans.$inferSelect;
export type SessionSegmentRow = typeof sessionSegments.$inferSelect;
export type MetricRow = typeof metrics.$inferSelect;
export type SessionWatcherOffsetRow = typeof sessionWatcherOffsets.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type RunPhaseRow = typeof runPhases.$inferSelect;
export type RunQuestionRow = typeof runQuestions.$inferSelect;
export type RunNarrationRow = typeof runNarration.$inferSelect;
export type RunPhaseAnomalyRow = typeof runPhaseAnomalies.$inferSelect;
export type RunAskArthThreadRow = typeof runAskArthThreads.$inferSelect;
export type RunAskArthMessageRow = typeof runAskArthMessages.$inferSelect;
export type RunSecurityEventRow = typeof runSecurityEvents.$inferSelect;
// ─── Turn facts (Run Explorer) ───────────────────────────────────────────────
// One row per assistant message.id of a Claude Code transcript (last line wins).
// Measured facts ONLY: cost, provider and routing reason are derived at read
// time so a rate change never rewrites rows. No FK on session_id: the watcher
// may insert before sessions_v1 exists (watcher.ts upsertSessionRow). Token
// counts use mode "number" (JS-safe for any realistic transcript).
// Migration: drizzle/0018_turn_facts.sql (hand-written, idempotent; owner
// approved this delta as "0014" — renumbered because 0014-0017 were taken).

export const turnFacts = pgTable("turn_facts", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  sessionId: text("session_id").notNull(),
  messageId: text("message_id").notNull(),
  requestId: text("request_id"),
  tsFirst: timestamp("ts_first", { withTimezone: true, mode: "date" }).notNull(),
  tsLast: timestamp("ts_last", { withTimezone: true, mode: "date" }).notNull(),
  model: text("model").notNull(),
  isSidechain: boolean("is_sidechain").notNull().default(false),
  inputTok: bigint("input_tok", { mode: "number" }).notNull().default(0),
  // NULL = the field was missing in the usage record (never coerced to 0; SC-21).
  cacheReadTok: bigint("cache_read_tok", { mode: "number" }),
  cacheCreationTok: bigint("cache_creation_tok", { mode: "number" }),
  cacheWrite5mTok: bigint("cache_write_5m_tok", { mode: "number" }),
  cacheWrite1hTok: bigint("cache_write_1h_tok", { mode: "number" }),
  outputTok: bigint("output_tok", { mode: "number" }).notNull().default(0),
  // usage.speed verbatim: 'fast' | 'standard' | NULL = not recorded.
  speed: text("speed"),
  // Duplicate transcript lines of this message.id disagreed on usage (sticky once set).
  usageDisagree: boolean("usage_disagree").notNull().default(false),
  routingLine: text("routing_line"),
  ingestedAt: timestamp("ingested_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (t) => ({
  sessionMessageUniq: uniqueIndex("turn_facts_session_message_uniq").on(t.sessionId, t.messageId),
  sessionTsIdx: index("turn_facts_session_ts_idx").on(t.sessionId, t.tsFirst),
  requestIdx: index("turn_facts_request_idx").on(t.requestId).where(sql`request_id IS NOT NULL`),
}));

// ─── OTEL log events (Run Explorer: latency, TTFT, errors) ───────────────────
// Only api_request / api_error / api_retries_exhausted are stored, and only an
// allowlist of metadata attributes (never prompts, responses, tool inputs or
// user ids). `error` is the provider message truncated to 500 chars. Dedupe key:
// (COALESCE(session_id,''), event_name, COALESCE(event_seq,-1), ts, COALESCE(request_id,'')) so that
// retransmitted batches are no-ops on any PostgreSQL version (no NULLS NOT DISTINCT).
// Migration: drizzle/0019_otel_log_events.sql (hand-written, idempotent).

export const otelLogEvents = pgTable("otel_log_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  sessionId: text("session_id"),
  promptId: text("prompt_id"),
  requestId: text("request_id"),
  eventName: text("event_name").notNull(),
  eventSeq: bigint("event_seq", { mode: "number" }),
  ts: timestamp("ts", { withTimezone: true, mode: "date" }).notNull(),
  model: text("model"),
  statusCode: integer("status_code"),
  durationMs: bigint("duration_ms", { mode: "number" }),
  ttftMs: bigint("ttft_ms", { mode: "number" }),
  attempt: integer("attempt"),
  error: text("error"),
  attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull(),
  ingestedAt: timestamp("ingested_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (t) => ({
  dedupeUniq: uniqueIndex("otel_log_events_dedupe_uniq").on(
    sql`COALESCE(${t.sessionId}, '')`,
    t.eventName,
    sql`COALESCE(${t.eventSeq}, -1)`,
    t.ts,
    sql`COALESCE(${t.requestId}, '')`,
  ),
  sessionTsIdx: index("otel_log_events_session_ts_idx").on(t.sessionId, t.ts),
  requestIdx: index("otel_log_events_request_idx").on(t.requestId).where(sql`request_id IS NOT NULL`),
}));

export type TurnCostFactRow = typeof turnCostFacts.$inferSelect;
export type CloudFindingsRow = typeof cloudFindings.$inferSelect;
export type EvaluationAttemptRow = typeof evaluationAttempts.$inferSelect;
export type EvaluationOutcomeRow = typeof evaluationOutcomes.$inferSelect;
export type TurnFactRow = typeof turnFacts.$inferSelect;
export type OtelLogEventRow = typeof otelLogEvents.$inferSelect;
