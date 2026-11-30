/**
 * Run Explorer public types (plan "API Contract"). Binding: frontend, CLI and
 * tests all consume these. Exported from @arth/engine.
 */
import type { CostValue } from "@arth/shared";

export type { CostValue };

export type RoutingReason =
  | "repoint"
  | "fallback"
  | "proxy_plain"
  | "no_proxy_log"
  | "unattributed";

export interface TurnRow {
  index: number;
  messageId: string;
  requestId: string | null;
  tsFirst: string;
  tsLast: string;
  model: string;
  isSidechain: boolean;
  provider: "anthropic" | "fireworks" | "local" | "unknown";
  /** From span skillName, else gaps.phase. */
  phase: string | null;
  tokens: {
    input: number;
    /** null = the usage field was missing in the transcript ("not recorded"), never 0. */
    cacheRead: number | null;
    /** null = the usage field was missing in the transcript ("not recorded"), never 0. */
    cacheCreation: number | null;
    cacheWrite5m: number | null;
    cacheWrite1h: number | null;
    output: number;
  };
  /** cacheRead / (input + cacheRead + cacheCreation) as a percentage; null when the denominator is 0 or cacheRead/cacheCreation is not recorded. */
  cacheHitPct: number | null;
  cost: CostValue;
  costSplit: Record<"uncached" | "cacheRead" | "cacheWrite" | "output", CostValue>;
  routing: {
    reason: RoutingReason;
    answered: string;
    requested: string | null;
    flags: string[];
    traceLine: string | null;
    match: "exact" | "window" | null;
  };
  latency:
    | { kind: "ms"; ms: number; ttftMs: number | null }
    | { kind: "na"; reason: "logs_exporter_off" | "no_match" };
  error: null | {
    type: string;
    cause: string;
    nextStep: string;
    source: "otel" | "proxy";
  };
}

/** An error from the OTEL logs that matches no transcript turn (a failed request has no assistant message). */
export interface SessionError {
  ts: string;
  /** "http_<status>", "retries_exhausted" or "api_error". */
  type: string;
  cause: string;
  nextStep: string;
  source: "otel";
  model: string | null;
  statusCode: number | null;
  requestId: string | null;
  /** attempt (api_error) or total attempts (api_retries_exhausted). */
  attempts: number | null;
}

export interface RunTimeline {
  sessionId: string;
  live: boolean;
  rateVersion: string;
  rateDate: string;
  mode:
    | "plain"
    | "proxy_subagents"
    | "proxy_whole_session"
    | "proxy_lane_unknown"
    | "direct"
    | "eval_arm"
    | "unknown";
  evalArm: null | { tag: string; armSpec: string; mainLoopOnClaude: boolean };
  /** Sums usd only. */
  total: CostValue;
  totalPartial: boolean;
  models: {
    model: string;
    provider: TurnRow["provider"];
    turns: number;
    cost: CostValue;
  }[];
  unregisteredModels: string[];
  attribution: {
    matchedExact: number;
    matchedWindow: number;
    unattributed: number;
    noProxyLog: number;
    /** Caveats about the proxy log, e.g. "proxy log truncated to last 64 MB". */
    notes: string[];
  };
  /** Data-source caveats, e.g. "transcript no longer on disk; showing stored facts". */
  notices: string[];
  logsExporter: "on" | "off";
  /**
   * True when error data exists for this session (OTEL api_request/api_error rows
   * stored). Only then does a turn's `error: null` mean "no error"; otherwise it
   * means "not checked". (Phase 4 contract addition.)
   */
  errorDataPresent: boolean;
  /** OTEL errors that match no turn (e.g. a request that failed before any assistant message). Newest 100. */
  unmatchedErrors: SessionError[];
  gaps: Partial<
    Record<"router" | "decisions" | "memory" | "nexus" | "phase" | "quality", "not_yet_linked">
  >;
  quality: {
    outcome: string | "not_recorded";
    tests: string | "not_recorded";
    reviewVerdict: string | "not_recorded";
    audit: {
      mislabelledModels: number;
      staleRate: boolean;
      missingTurns: number;
      /** Lines in the transcript(s) that could not be parsed or recognised (Phase 1 contract addition). */
      unrecognizedLines: number;
      /** Lines flagged isApiErrorMessage or synthetic: API errors visible in the transcript (addition). */
      apiErrorLines: number;
      /** message.ids whose duplicate lines disagree on usage (addition). */
      usageDisagreements: number;
      /** Turns with missing/inconsistent cache usage fields (addition). */
      cacheAnomalies: number;
    };
  };
  /** No turn facts yet -> ingest hint. */
  firstRun: boolean;
  turns: TurnRow[];
}
