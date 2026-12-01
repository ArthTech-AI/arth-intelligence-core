// ─── State: Database ──────────────────────────────────────────────────────────
export { createDb, closeDb } from "./state/db.js";
export type { EngineDb } from "./state/db.js";

// ─── Auth seam (#233; ee-seams 2c): the verifier itself is team code in
// @arth/ee-cloud, shared by the team engine entry and the team dashboard ─────
export { setPrincipalResolver, authEnforced, requireRole, PRINCIPAL_CONTEXT_KEY } from "./server/auth.js";
export type { AuthExtension } from "./server/auth.js";
export { registerEdition, currentEdition, editionLine, CORE_VERSION } from "./edition.js";
export type { EditionRegistration } from "./edition.js";
export type { Principal, ArthRole } from "./server/auth.js";

// ─── State: App settings (runtime-toggleable flags) ──────────────────────────
export {
  getAppSetting,
  setAppSetting,
  isNativeAutoTagEnabled,
  clearSettingsCache,
  NATIVE_AUTOTAG_KEY,
} from "./state/settings.js";

// ─── State: Schema ────────────────────────────────────────────────────────────
export {
  projects,
  sessions,
  agents,
  events,
  patterns,
  toolScores,
  agentScores,
  skillScores,
  sessionFacets,
  hookScores,
  sessionInsights,
  traces,
  spans,
  sessionSegments,
  turnCostFacts,
  turnFacts,
  otelLogEvents,
  appSettings,
  evaluationAttempts,
} from "./state/schema.js";
export type { TraceRow, SpanRow, SessionSegmentRow, EvaluationAttemptRow } from "./state/schema.js";

// ─── State: Store ─────────────────────────────────────────────────────────────
export {
  createProject,
  getProject,
  listProjects,
  updateProject,
  deleteProject,
  createSession,
  updateSession,
  stampSessionRunId,
  getSession,
  getActiveSessions,
  listSessions,
  createAgent,
  updateAgent,
  getActiveAgents,
  recordEvent,
  getEvents,
  recordPattern,
  queryPatterns,
  updatePattern,
  getAllPatterns,
  ingestSessionFacets,
  getSessionFacets,
  listProjectFacets,
  recordHookOutcome,
  getHookScores,
} from "./state/store.js";
export type {
  CreateProjectInput,
  CreateSessionInput,
  CreateAgentInput,
  RecordEventInput,
  RecordPatternInput,
  IngestSessionFacetsInput,
  RecordHookOutcomeInput,
} from "./state/store.js";

// ─── Intelligence: Segmenter ─────────────────────────────────────────────────
export { applySegmenterToBatch, isPrSkillComplete, isContextRestartAdvised } from "./intelligence/segmenter.js";
export type { SegmenterDeps, SegmentRow } from "./intelligence/segmenter.js";

// ─── Scripts: Segment Backfill ────────────────────────────────────────────────
export { backfillSession, resetAndBackfillSession, backfillAll } from "./scripts/backfill-segments.js";
export type { BackfillOptions, BackfillResult } from "./scripts/backfill-segments.js";

// ─── Intelligence: Scorer ─────────────────────────────────────────────────────
export {
  recordTaskOutcome,
  getToolScores,
  getTaskTypeScores,
  getBestToolForTask,
} from "./intelligence/scorer.js";
export type { TaskType, TaskOutcome } from "./intelligence/scorer.js";

// ─── Evaluation evidence: portable, privacy-preserving attempt contract ──────
export { parseEvaluationAttempt, summarizeEvaluationAttempts, summarizeEvaluationEvidence } from "./evaluation/attempt-contract.js";
export type { EvaluationAttemptV1, EvaluationArmSummary, EvaluationEvidenceSummary, AttemptStatus, LabelSource } from "./evaluation/attempt-contract.js";

// ─── Intelligence: Recommender ────────────────────────────────────────────────
export {
  getRecommendations,
  getOptimalRouting,
  shouldVerify,
  getCoverageGaps,
  getProjectedSavings,
} from "./intelligence/recommender.js";
export type {
  ToolRecommendation,
  RoutingEntry,
  VerifyDecision,
  CoverageGap,
  ProjectedSavings,
} from "./intelligence/recommender.js";

// ─── Intelligence: Agent Scorer ───────────────────────────────────────────────
export {
  recordAgentOutcome,
  getAgentScores,
  getBestAgentForTask,
  recordSkillOutcome,
  getSkillScores,
} from "./intelligence/agent-scorer.js";
export type {
  AgentOutcome,
  SkillOutcome,
} from "./intelligence/agent-scorer.js";

// ─── Intelligence: Hook Scorer ────────────────────────────────────────────────
export {
  scoreHookOutcome,
  analyzeHookEffectiveness,
  getTopHooks,
} from "./intelligence/hook-scorer.js";
export type {
  HookEffectivenessReport,
  HookAnalysis,
} from "./intelligence/hook-scorer.js";

// ─── Intelligence: Session Metrics ───────────────────────────────────────────
export {
  inferGateResults,
  detectRevert,
  computeSessionMetrics,
} from "./intelligence/session-metrics.js";
export type {
  GateInference,
  SessionMetrics,
} from "./intelligence/session-metrics.js";

// ─── Gates ───────────────────────────────────────────────────────────────────
export { runLintGate, runTestGate, runGates } from "./gates/index.js";
export type { GateCheckResult, GateConfig } from "./gates/index.js";

// ─── Learning ────────────────────────────────────────────────────────────────
export { extractPatterns, upsertPatterns } from "./learning/index.js";
export type { ExtractedPattern } from "./learning/index.js";

// ─── Orchestrator ────────────────────────────────────────────────────────────
export { orchestrate } from "./orchestrator/index.js";
export type {
  OrchestratorOptions,
  OrchestratorResult,
  StepResult,
} from "./orchestrator/index.js";

export { decomposeTask } from "./orchestrator/decomposer.js";
export type { TaskPlan, TaskStep } from "./orchestrator/decomposer.js";

export { dispatchTask, isDispatchable, getToolCommand } from "./orchestrator/dispatcher.js";
export type { DispatchResult, DispatchOptions } from "./orchestrator/dispatcher.js";

export { handleFailure, classifyRisk } from "./orchestrator/failure-handler.js";
export type { FailureAction, FailureContext } from "./orchestrator/failure-handler.js";

// ─── Adapters: Types ──────────────────────────────────────────────────────────
export type {
  ToolAdapter,
  ToolInfo,
  Session,
  AgentEvent,
  Cost,
  ToolCapability,
  ToolName,
  ModelTier,
  SessionStatus,
  EventType,
} from "./adapters/types.js";

// ─── Adapters ─────────────────────────────────────────────────────────────────
export { ClaudeCodeAdapter } from "./adapters/claude-code.js";
export { CodexCliAdapter } from "./adapters/codex-cli.js";
export { CursorAdapter } from "./adapters/cursor.js";
export { GeminiCliAdapter } from "./adapters/gemini-cli.js";
export { KiroAdapter } from "./adapters/kiro.js";

// ─── Parsers ─────────────────────────────────────────────────────────────────
export { parseClaudeCodeLogs, parseProjectTranscripts, scanProjectSessions, parseCodexSessions, getProjectGitState } from "./parsers/index.js";
export type {
  ClaudeCodeSession,
  ClaudeCodeParserResult,
  SessionSnapshot,
  SessionPhase,
  SessionFacetsData,
  ToolkitAction,
  SubagentSnapshot,
  GitState,
  DailyStats,
  ModelUsageEntry,
  CodexSession,
  CodexToolCall,
} from "./parsers/index.js";

// ─── Intelligence: Velocity ───────────────────────────────────────────────────
export {
  computeVelocityScore,
  getToolkitCoverageRate,
} from "./intelligence/velocity.js";
export type {
  VelocityResult,
  ToolkitCoverageResult,
} from "./intelligence/velocity.js";

// ─── Intelligence: Insight Engine ────────────────────────────────────────────
export {
  generateInsights,
  persistInsights,
  loadInsights,
} from "./intelligence/insight-engine.js";
export type { Insight, InsightMetric } from "./intelligence/insight-engine.js";

// ─── Scanners ────────────────────────────────────────────────────────────────
export { scanAllSessions } from "./scanners/index.js";
export { registerScanner, getScanner, getAllScanners } from "./scanners/index.js";
export { detectCladeBlocks } from "./scanners/index.js";
export type { LiveScanner, ScanOptions } from "./scanners/index.js";

// ─── Runs: Orchestrate-Tab (Phase 3 surface) ──────────────────────────────────
// Repository, control queue, runner, bus, and error types for the orchestrate tab.
// Dashboard imports ONLY from @arth/engine (this file) — never from dist/runs/*.
export {
  createRunsRepo,
  ConcurrentRunError,
  ACTIVE_STATUSES,
  COMPLETED_STATUSES,
} from "./runs/repo.js";
export type {
  RunsRepo,
  RunStatus,
  RunPhaseStatus,
  CreateRunInput,
  CreatePhaseInput,
  CreateQuestionInput,
  AppendNarrationInput,
} from "./runs/repo.js";

/**
 * getPhaseDependencies — canonical phase dependency map used by skip-phase route
 * and runner._checkSkipDependencies. Exported here so the route doesn't duplicate
 * the map (MED #9).
 */
export function getPhaseDependencies(phaseName: string): string[] {
  const deps: Record<string, string[]> = {
    ship: ["review-pr (PR URL required)"],
    review_pr: ["implement (commits required)"],
    qa: ["implement (code required)"],
    implement: ["planning (plan required)"],
    planning: [],
  };
  return deps[phaseName] ?? [];
}

export {
  RunControlQueue,
  getRunControlQueue,
  setRunControlQueueForTesting,
  InjectTooLongError,
  InjectRateLimitError,
  INJECT_MAX_LENGTH,
  INJECT_MAX_PER_RUN,
} from "./runs/control.js";

export {
  RunRunner,
  MissingApiKeyError,
  ClaudeAgentSdkMissingError,
  SkipDependencyError,
  ShipGateNotConfirmed,
  PHASE_CHAIN,
} from "./runs/runner.js";
export type { PhaseName, StartRunInput } from "./runs/runner.js";
export {
  claudeAgentSdkAvailable,
  localRunSdkReady,
  CLAUDE_AGENT_SDK_INSTALL_COMMAND,
  CLAUDE_AGENT_SDK_VERSION,
} from "./runs/agent-sdk.js";

export {
  RunEventBus,
  getRunEventBus,
  setRunEventBusForTesting,
} from "./api/run-sse-bus.js";
export type {
  RunEvent,
  RunEventInput,
  RunEventType,
  NarrationKind,
  GateType,
  RunSummaryUpdate,
  RunPhaseStartedEvent,
  RunPhaseEndedEvent,
  RunNarrationEvent,
  RunQuestionOpenedEvent,
  RunQuestionAnsweredEvent,
  RunGateRequestedEvent,
  RunToolEvent,
  RunTerminalEvent,
  RunPlanAmendedEvent,
  RunResyncEvent,
  // #91: live story event types
  RunAssistantTextEvent,
  RunAssistantToolUseEvent,
  RunAssistantToolResultEvent,
  RunAgentSpawnedEvent,
  RunPhaseReportEvent,
  PhaseReport,
} from "./api/run-sse-bus.js";

export {
  Narrator,
} from "./runs/narrator.js";

export {
  FlagRegistry,
} from "./runs/flag-registry.js";

export {
  getInstalledBundles,
  isInternalDevInstall,
} from "./runs/bundle-discovery.js";
export type { InstalledBundle } from "./runs/bundle-discovery.js";

// ─── Run kinds + findings (core; the cloud runs surface lives in @arth/ee-cloud) ───
export { CLOUD_RUN_KINDS, isCloudRunKind, isCloudRun, cloudKindOf } from "./runs/run-kind.js";
export type { CloudRunKind } from "./runs/run-kind.js";
export {
  parseFindings,
  parseCalibrateFindings,
  parsePlanningFindings,
} from "./findings/findings-parser.js";
export type {
  FindingsDoc,
  CalibrateFindings,
  PlanningFindings,
  FindingsSection,
  CustomAgent,
  KGNode,
  KGEdge,
  KGCluster,
  KnowledgeGraph,
  TechDebtSummary,
  KnowledgeStats,
  DiscoverySummary,
} from "@arth/shared";
export { createFindingsRepo } from "./findings/findings-repo.js";
export type { FindingsRepo, UpsertFindingsInput } from "./findings/findings-repo.js";
export { cloudFindings } from "./state/schema.js";
export type { CloudFindingsRow } from "./state/schema.js";
// OTLP ingest helpers (used by the dashboard's cloud-OTLP route — persists to
// Hub tables AND drives the live cloud run).
export { normalizeOtlpBody } from "./ingestion/otlp-normalize.js";
// Session-watcher transcript → OTLP mapping (used by dashboard tests to replay real transcripts).
export { mapJsonlToOtlp } from "./session-watcher/jsonl-mapper.js";
export type { JsonlEntry } from "./session-watcher/jsonl-mapper.js";
export type { NormalizeResult } from "./ingestion/otlp-normalize.js";
export { persistNormalized } from "./ingestion/persist.js";
export { persistOtlpMetrics } from "./ingestion/persist-metrics.js";
export type { OtlpMetricsBody } from "./ingestion/otlp-normalize.js";

// Schema types for runs tables (read by dashboard queries)
export {
  runs,
  runPhases,
  runQuestions,
  runNarration,
  runAskArthThreads,
  runAskArthMessages,
} from "./state/schema.js";
export type {
  RunRow,
  RunPhaseRow,
  RunQuestionRow,
  RunNarrationRow,
  RunAskArthThreadRow,
  RunAskArthMessageRow,
} from "./state/schema.js";

// ─── arth-memory integration (optional) ─────────────────────────────────────
// Fail-open everywhere: ARTH_MEMORY_URL unset ⇒ every export below no-ops.
export {
  memoryUrl,
  memoryConfigured,
  memoryJwtSecret,
  isMemoryAttached,
  probeMemory,
  initMemoryAttachment,
  resetMemoryAttachment,
} from "./memory/config.js";
export { mintArthJwt, verifyArthJwt as verifyArthMemoryJwt } from "./memory/jwt.js";
export type { ArthJwtClaims, MintOptions } from "./memory/jwt.js";
export {
  postMemoryItem,
  postIngest,
  getMemoryContext,
  checkConstraints,
} from "./memory/client.js";
export type {
  MemoryItem,
  MemoryScope,
  MemoryProvenance,
  IngestPayload,
  ConstraintViolation,
} from "./memory/client.js";
export { ArthMemorySink, mapKnowledge, dashboardBase } from "./memory/arth-memory-sink.js";
export type { KnowledgeSink, KnowledgeSinkInput, KnowledgeSinkResult } from "./knowledge/sink.js";
export { publishRunKnowledge, MEMORY_STATUS_KEY } from "./memory/publish.js";
export type { MemoryStatusSnapshot } from "./memory/publish.js";
export { canonicalProjectId, normalizeGitRemoteSlug, projectBasename } from "@arth/shared";
export { constraintGate } from "./memory/constraint-gate.js";
export type { ConstraintGateResult } from "./memory/constraint-gate.js";
export { memoryCitationsFor } from "./memory/citations.js";
export type { MemoryCitation } from "./memory/citations.js";
export { memorySandboxEnv } from "./memory/sandbox-env.js";
export { getMemoryAbCut } from "./memory/ab-cut.js";
export type { MemoryAbCut, MemoryAbArm } from "./memory/ab-cut.js";

// ─── Run Explorer (per-turn model/cost/routing read model) ───────────────────
export { buildRunTimeline, buildTimelineFromTranscripts, sessionExists, LIVE_WINDOW_MS, priceExtractedTurn, listPriceUsd } from "./run-explorer/read-model.js";
export { loadTurnFactsForSessions } from "./run-explorer/turn-facts.js";
export type { RunTimelineOpts, TimelineInput } from "./run-explorer/read-model.js";
export { resolveProxyLogPath } from "./run-explorer/proxy-log.js";
export { findSessionTranscripts, findLatestSessionId, TranscriptReadError, watcherProjectsDir, timelineProjectsDir } from "./run-explorer/transcript-files.js";
export type { RunTimeline, TurnRow, RoutingReason, CostValue, SessionError } from "./run-explorer/types.js";

// ─── Run Explorer: OTLP logs ingest ──────────────────────────────────────────
export { ingestOtlpLogs, normalizeOtlpLogs, OtlpLogsShapeError, normalizeSpeed } from "./ingestion/otlp-logs.js";
export type { IngestLogsResult } from "./ingestion/otlp-logs.js";
