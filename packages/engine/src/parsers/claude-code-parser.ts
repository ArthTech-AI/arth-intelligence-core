import { readdir, readFile, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { priceRequest } from "@arth/shared";
import type { TaskType } from "../intelligence/scorer.js";

// ─── Raw JSON shapes (what Claude Code writes to disk) ─────────────────────

interface RawSessionMeta {
  session_id: string;
  project_path: string;
  start_time: string;
  duration_minutes: number;
  input_tokens: number;
  output_tokens: number;
  tool_counts: Record<string, number>;
  languages: Record<string, number>;
  git_commits: number;
  git_pushes?: number;
  tool_errors: number;
  lines_added: number;
  lines_removed: number;
  files_modified: number;
}

interface RawFacets {
  underlying_goal?: string;
  goal_categories: Record<string, number>;
  outcome: "fully_achieved" | "mostly_achieved" | "partially_achieved" | "not_achieved";
  claude_helpfulness: string;
  session_type: string;
  friction_counts?: Record<string, number>;
  session_id: string;
}

interface RawStatsCache {
  version: number;
  lastComputedDate: string;
  dailyActivity: RawDailyActivity[];
  modelUsage?: Record<string, RawModelUsage>;
}

interface RawDailyActivity {
  date: string;
  messageCount: number;
  sessionCount: number;
  toolCallCount: number;
}

interface RawModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

// ─── Parsed output types ────────────────────────────────────────────────────

export interface ClaudeCodeSession {
  sessionId: string;
  projectPath: string;
  startTime: string;
  durationSecs: number;
  inputTokens: number;
  outputTokens: number;
  /** Exact-model-id list price; null when no request could be priced (unregistered or unknown model). */
  costUsd: number | null;
  toolCounts: Record<string, number>;
  languages: Record<string, number>;
  gitCommits: number;
  gitPushes: number;
  toolErrors: number;
  linesAdded: number;
  linesRemoved: number;
  filesModified: number;
  success: boolean;
  taskType: TaskType;
  outcome: string;
  helpfulness: string;
  sessionType: string;
  goalCategories: Record<string, number>;
  /**
   * Phase 2 (orchestrate-tab): run_id from ARTH_RUN_ID env var injected by sdk-adapter.ts.
   * NULL for terminal Claude Code sessions (backward compat).
   * Primary path: extracted from session-init metadata env block in JSONL.
   * Secondary: sidecar file fallback (only used if env propagation fails per Phase 0 findings).
   */
  runId?: string | null;
}

export interface DailyStats {
  date: string;
  messageCount: number;
  sessionCount: number;
  toolCallCount: number;
}

export interface ModelUsageEntry {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface ClaudeCodeParserResult {
  sessions: ClaudeCodeSession[];
  dailyStats: DailyStats[];
  modelUsage: ModelUsageEntry[];
}

// ─── Goal category → TaskType mapping ───────────────────────────────────────

const CATEGORY_TO_TASK_TYPE: Record<string, TaskType> = {
  debugging_investigation: "implementation",
  code_fix: "implementation",
  new_feature_creation: "implementation",
  code_refactoring: "refactoring",
  pr_creation_and_merge: "pr-creation",
  testing: "testing",
  code_review: "code-review",
  planning: "planning",
  question_answering: "research",
  documentation: "research",
  learning: "research",
  exploration: "research",
};

function inferTaskType(goalCategories: Record<string, number>): TaskType {
  let bestCategory = "";
  let bestCount = 0;

  for (const [category, count] of Object.entries(goalCategories)) {
    if (count > bestCount) {
      bestCount = count;
      bestCategory = category;
    }
  }

  return CATEGORY_TO_TASK_TYPE[bestCategory] ?? "implementation";
}

function isSuccess(outcome: string): boolean {
  return outcome === "fully_achieved" || outcome === "mostly_achieved";
}

/**
 * Per-request cost accumulator: each assistant message is priced by its EXACT
 * model id (priceRequest). Unpriced requests add nothing; a session where no
 * request could be priced has no cost (null), never a guessed tier price.
 */
interface RequestCostAcc {
  usd: number;
  priced: number;
  unpriced: number;
}

function newCostAcc(): RequestCostAcc {
  return { usd: 0, priced: 0, unpriced: 0 };
}

function addRequestCost(
  acc: RequestCostAcc,
  model: string | null | undefined,
  usage: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number },
): void {
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const p = priceRequest(model, {
    input: n(usage.input_tokens),
    output: n(usage.output_tokens),
    cacheCreation: n(usage.cache_creation_input_tokens),
    cacheRead: n(usage.cache_read_input_tokens),
  });
  if (p.usd === null) acc.unpriced++;
  else {
    acc.usd += p.usd;
    acc.priced++;
  }
}

function costAccTotal(acc: RequestCostAcc): number | null {
  return acc.priced === 0 && acc.unpriced > 0 ? null : acc.usd;
}

// ─── File reading helpers ───────────────────────────────────────────────────

async function readJsonFiles<T>(dir: string): Promise<T[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const results: T[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(dir, entry), "utf-8");
      results.push(JSON.parse(raw) as T);
    } catch {
      // Skip malformed files
    }
  }
  return results;
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ─── JSONL transcript parser (fallback for -p mode and fresh sessions) ──────

export interface JsonlMessage {
  type: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  /**
   * #80: env is NOT serialized into the JSONL stream by the SDK (Options.env only
   * sets child-process env, not message content). This field is intentionally absent
   * from real JSONL files. run_id is now extracted via the <arth_run_id> prompt marker.
   */
  env?: Record<string, string>;
  message?: {
    role?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
    content?: Array<{
      type: string;
      name?: string;
      text?: string;
      input?: Record<string, unknown>;
    }>;
  };
}

/** #80: Regex to extract ARTH_RUN_ID from the prompt marker injected by sdk-adapter.ts */
export const ARTH_RUN_ID_MARKER_RE = /<arth_run_id>(run_[a-zA-Z0-9_-]+)<\/arth_run_id>/;

/**
 * Infer task type from tool usage patterns when facet data is unavailable.
 * Uses heuristics based on which tools were called and how.
 */
export function inferTaskTypeFromTools(toolCounts: Record<string, number>): TaskType {
  const total = Object.values(toolCounts).reduce((a, b) => a + b, 0);
  if (total === 0) return "implementation";

  const readHeavy = ((toolCounts["Read"] ?? 0) + (toolCounts["Glob"] ?? 0) + (toolCounts["Grep"] ?? 0)) / total;
  const writeHeavy = ((toolCounts["Write"] ?? 0) + (toolCounts["Edit"] ?? 0)) / total;
  const bashHeavy = (toolCounts["Bash"] ?? 0) / total;

  // If mostly reading with little writing, it's research or code-review
  if (readHeavy > 0.7 && writeHeavy < 0.1) return "code-review";
  // If test-related bash commands dominate
  if (bashHeavy > 0.4 && writeHeavy < 0.2) return "testing";
  // Default to implementation for write-heavy sessions
  return "implementation";
}


/**
 * Parse a single JSONL transcript file into a ClaudeCodeSession.
 * These files live at ~/.claude/projects/<encoded-path>/<session-id>.jsonl
 */
async function parseJsonlTranscript(filePath: string): Promise<ClaudeCodeSession | null> {
  try {
    const rl = createInterface({
      input: createReadStream(filePath),
      crlfDelay: Infinity,
    });

    let sessionId = "";
    let projectPath = "";
    let model = "";
    const timestamps: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheCreateTokens = 0;
    let cacheReadTokens = 0;
    const costAcc = newCostAcc();
    const toolCounts: Record<string, number> = {};
    const filesModified = new Set<string>();
    let gitCommits = 0;
    let toolErrors = 0;
    let linesAdded = 0;
    let linesRemoved = 0;
    // Phase 2 (orchestrate-tab): extract ARTH_RUN_ID from env block in session-init messages.
    // Primary path (Phase 0 confirmed): Options.env propagates to subprocess env block in JSONL.
    let runId: string | null = null;

    for await (const line of rl) {
      if (!line.trim()) continue;
      // Skip extremely long lines — deeply nested JSON can stack-overflow JSON.parse
      if (line.length > 200_000) continue;
      let msg: JsonlMessage;
      try {
        msg = JSON.parse(line) as JsonlMessage;
      } catch {
        continue;
      }

      // Extract session metadata from the first message
      if (!sessionId && msg.sessionId) sessionId = msg.sessionId;
      if (!projectPath && msg.cwd) projectPath = msg.cwd;

      // #80 fix: Extract ARTH_RUN_ID from the prompt marker injected by sdk-adapter.ts.
      // Options.env is NOT serialized into JSONL (msg.env is always absent in real files).
      // The marker <arth_run_id>run_xxx</arth_run_id> appears in the first user message's
      // content text blocks. Scan all user messages once; first match wins.
      if (!runId && msg.type === "user" && msg.message?.role === "user") {
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const text = block.text ?? (block.input ? JSON.stringify(block.input) : "");
            const m = ARTH_RUN_ID_MARKER_RE.exec(text);
            if (m?.[1]) {
              runId = m[1];
              break;
            }
          }
        }
      }
      if (msg.timestamp) timestamps.push(msg.timestamp);

      // Extract model, tokens, and tool usage from assistant messages
      if (msg.type === "assistant" && msg.message) {
        if (!model && msg.message.model) model = msg.message.model;

        const usage = msg.message.usage;
        if (usage) {
          inputTokens += usage.input_tokens ?? 0;
          outputTokens += usage.output_tokens ?? 0;
          cacheCreateTokens += usage.cache_creation_input_tokens ?? 0;
          cacheReadTokens += usage.cache_read_input_tokens ?? 0;
          addRequestCost(costAcc, msg.message.model, usage);
        }

        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === "tool_use" && block.name) {
              toolCounts[block.name] = (toolCounts[block.name] ?? 0) + 1;
              const input = block.input ?? {};
              const fp = input.file_path as string | undefined;
              if (fp) filesModified.add(fp);
              const cmd = input.command as string | undefined;
              if (cmd?.includes("git commit")) gitCommits++;
            }
          }
        }
      }

      // Check tool results for errors
      if (msg.type === "user" && msg.message) {
        const content = (msg.message as unknown as { content?: Array<{ type: string; is_error?: boolean }> }).content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === "tool_result" && block.is_error) toolErrors++;
          }
        }
      }
    }

    if (!sessionId || timestamps.length === 0) return null;

    // Use the filename UUID as sessionId fallback
    if (!sessionId) {
      const filename = basename(filePath, ".jsonl");
      sessionId = filename;
    }

    const startTime = timestamps.reduce((a, b) => (a < b ? a : b));
    const endTime = timestamps.reduce((a, b) => (a > b ? a : b));
    const durationSecs = (new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000;

    const effectiveInput = inputTokens + cacheCreateTokens + cacheReadTokens;
    const costUsd = costAccTotal(costAcc);
    const taskType = inferTaskTypeFromTools(toolCounts);

    // Heuristic: sessions with meaningful writes relative to errors are successful.
    // A few errors are normal (e.g. file not found before creating it).
    const writeCount = (toolCounts["Write"] ?? 0) + (toolCounts["Edit"] ?? 0);
    const totalTools = Object.values(toolCounts).reduce((a, b) => a + b, 0);
    const errorRate = totalTools > 0 ? toolErrors / totalTools : 1;
    const success = writeCount > 0 && errorRate < 0.5;

    return {
      sessionId,
      projectPath,
      startTime,
      durationSecs,
      inputTokens: effectiveInput,
      outputTokens,
      costUsd,
      toolCounts,
      languages: {},
      gitCommits,
      gitPushes: 0,
      toolErrors,
      linesAdded,
      linesRemoved,
      filesModified: filesModified.size,
      success,
      taskType,
      outcome: success ? "fully_achieved" : "partially_achieved",
      helpfulness: "unknown",
      sessionType: "headless",
      goalCategories: {},
      // Phase 2: stamp run_id if ARTH_RUN_ID was found in env block.
      // NULL for terminal Claude Code sessions (backward compat).
      runId: runId ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Scan ~/.claude/projects/ for JSONL transcript files that don't have
 * corresponding session-meta entries. Returns sessions parsed from transcripts.
 *
 * Performance: Only scans files modified in the last 7 days and limits
 * to 20 files per directory to avoid parsing thousands of old transcripts.
 * Skips files > 10MB to avoid stack overflow from deeply nested JSON lines.
 */
async function parseTranscriptFallback(
  baseDir: string,
  knownSessionIds: Set<string>,
): Promise<ClaudeCodeSession[]> {
  const projectsDir = join(baseDir, "projects");
  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return [];
  }

  const sessions: ClaudeCodeSession[] = [];
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000; // 7 days ago
  const MAX_FILES_PER_DIR = 20;
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB — larger files risk JSON.parse stack overflow

  for (const projDir of projectDirs) {
    const projPath = join(projectsDir, projDir);
    let dirStat;
    try {
      dirStat = await stat(projPath);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;

    let files: string[];
    try {
      files = await readdir(projPath);
    } catch {
      continue;
    }

    // Only look at .jsonl files, limited count
    const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));
    let scanned = 0;

    for (const file of jsonlFiles) {
      if (scanned >= MAX_FILES_PER_DIR) break;

      const sessionId = basename(file, ".jsonl");
      if (knownSessionIds.has(sessionId)) continue;

      // Only parse recent files, skip very large files
      const filePath = join(projPath, file);
      try {
        const fileStat = await stat(filePath);
        if (fileStat.mtimeMs < cutoff) continue;
        if (fileStat.size > MAX_FILE_SIZE) continue;
      } catch {
        continue;
      }

      scanned++;
      const session = await parseJsonlTranscript(filePath);
      if (session) sessions.push(session);
    }
  }

  return sessions;
}

/**
 * Encode a project path the way Claude Code does for its projects/ directory.
 * Replaces path separators with dashes and strips leading slash.
 */
export function encodeProjectPath(projectPath: string): string {
  return projectPath.replace(/\//g, "-");
}

/**
 * Parse JSONL transcripts for a single project only.
 * Much lighter than parseTranscriptFallback — scans one directory.
 *
 * @param projectPath - Absolute path to the project (e.g. /home/dev/MyProject)
 * @param knownSessionIds - Session IDs to skip (already ingested)
 */
export async function parseProjectTranscripts(
  projectPath: string,
  knownSessionIds?: Set<string>,
): Promise<ClaudeCodeSession[]> {
  const baseDir = join(homedir(), ".claude");
  const encoded = encodeProjectPath(projectPath);
  const projDir = join(baseDir, "projects", encoded);

  let files: string[];
  try {
    files = await readdir(projDir);
  } catch {
    return [];
  }

  const known = knownSessionIds ?? new Set<string>();
  const sessions: ClaudeCodeSession[] = [];
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const MAX_FILES = 20;
  const MAX_FILE_SIZE = 10 * 1024 * 1024;

  const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));
  let scanned = 0;

  for (const file of jsonlFiles) {
    if (scanned >= MAX_FILES) break;

    const sessionId = basename(file, ".jsonl");
    if (known.has(sessionId)) continue;

    const filePath = join(projDir, file);
    try {
      const fileStat = await stat(filePath);
      if (fileStat.mtimeMs < cutoff) continue;
      if (fileStat.size > MAX_FILE_SIZE) continue;
    } catch {
      continue;
    }

    scanned++;
    const session = await parseJsonlTranscript(filePath);
    if (session) sessions.push(session);
  }

  return sessions;
}

// ─── Lightweight session scanner (for dashboard live view) ──────────────────

export interface ToolkitAction {
  type: "skill" | "agent" | "hook";
  name: string;
  detail?: string; // agent subtype, skill args, hook event
  timestamp?: string;
}

export interface SessionPhase {
  taskType: string;
  prompt: string;
  startTime: string;
  toolCalls: number;
  filesModified: number;
  costUsd: number;
  workflow: ToolkitAction[];
}

/** Facets data from ~/.claude/usage-data/facets/ */
export interface SessionFacetsData {
  session_id: string;
  outcome: "fully_achieved" | "mostly_achieved" | "partially_achieved" | "not_achieved";
  session_type: "single_task" | "multi_task" | "exploratory" | "headless";
  claude_helpfulness: string;
  brief_summary?: string;
  underlying_goal?: string;
  primary_success?: string;
  goal_categories: Record<string, number>;
  friction_counts: Record<string, number>;
  user_satisfaction_counts?: Record<string, number>;
}

export interface SessionSnapshot {
  sessionId: string;
  tool: string;
  status: "active" | "idle" | "completed" | "failed";
  startTime: string;
  elapsedSecs: number;
  costUsd: number | null;
  taskType: string;
  summary: string;
  toolCalls: number;
  filesModified: number;
  model: string;
  /** Toolkit workflow: skills invoked, agents spawned, hooks fired */
  workflow: ToolkitAction[];
  /** Final outcome / last assistant text (truncated) */
  result: string;
  /** Git branch the session ran on */
  branch: string;
  /** Active subagents spawned by this session */
  subagents: SubagentSnapshot[];
  /** Latest activity for active sessions (tool + file or text snippet) */
  latestActivity: string;
  /** Session phases: sub-segments detected from skill invocations, time gaps, etc. */
  phases: SessionPhase[];
  /** Workflow grouping ID: feature name, branch slug, or session ID for standalone */
  workflowId: string;
  /** Human-readable workflow name */
  workflowName: string;
  /** Whether the branch was merged/deleted (for collapsed display) */
  merged: boolean;
  /** Facets data (outcome, friction, satisfaction) from usage-data */
  facets?: SessionFacetsData;
  /**
   * Orchestrate run ID linked to this session via sessions.run_id.
   * Populated for sessions spawned by /implement — used for deep-link badges.
   * HIGH #8: added to enable deep-link pill from session-activity → RunDetail.
   */
  runId?: string;
}

export interface SubagentSnapshot {
  id: string;
  status: "active" | "completed";
  toolCalls: number;
  filesModified: number;
  lastTool: string;
  lastFile: string;
  elapsedSecs: number;
}

/**
 * Lightweight scan of a project's live sessions across all registered tools.
 * Delegates to the scanner registry which runs all tool scanners in parallel.
 */
export async function scanProjectSessions(
  projectPath: string,
): Promise<SessionSnapshot[]> {
  const { scanAllSessions } = await import("../scanners/index.js");
  return scanAllSessions(projectPath);
}

/**
 * Get current git state for a project directory.
 */
export interface GitState {
  branch: string;
  uncommitted: number;
  unpushed: number;
  lastCommitMsg: string;
  lastCommitTime: string;
}

export async function getProjectGitState(projectPath: string): Promise<GitState | null> {
  try {
    const { execSync } = await import("child_process");
    const opts = { cwd: projectPath, encoding: "utf-8" as const, timeout: 5000 };

    const branch = execSync("git branch --show-current", opts).trim() || "HEAD";
    const statusLines = execSync("git status --porcelain", opts).trim();
    const uncommitted = statusLines ? statusLines.split("\n").length : 0;

    let unpushed = 0;
    try {
      const ahead = execSync("git rev-list --count @{u}..HEAD", opts).trim();
      unpushed = parseInt(ahead, 10) || 0;
    } catch { /* no upstream */ }

    let lastCommitMsg = "";
    let lastCommitTime = "";
    try {
      lastCommitMsg = execSync("git log -1 --format=%s", opts).trim();
      lastCommitTime = execSync("git log -1 --format=%cI", opts).trim();
    } catch { /* empty repo */ }

    return { branch, uncommitted, unpushed, lastCommitMsg, lastCommitTime };
  } catch {
    return null;
  }
}

// ─── Main parser ────────────────────────────────────────────────────────────

/**
 * Parse all Claude Code log files from the given directory.
 * Uses session-meta + facets as primary source, falls back to
 * parsing JSONL transcripts from ~/.claude/projects/ for sessions
 * that lack session-meta (e.g. -p mode, fresh/incomplete sessions).
 *
 * @param claudeDir - Path to the .claude directory (defaults to ~/.claude)
 */
export async function parseClaudeCodeLogs(
  claudeDir?: string,
): Promise<ClaudeCodeParserResult> {
  const baseDir = claudeDir ?? join(homedir(), ".claude");

  // Read all three data sources in parallel
  const [sessionMetas, facets, statsCache] = await Promise.all([
    readJsonFiles<RawSessionMeta>(join(baseDir, "usage-data", "session-meta")),
    readJsonFiles<RawFacets>(join(baseDir, "usage-data", "facets")),
    readJsonFile<RawStatsCache>(join(baseDir, "stats-cache.json")),
  ]);

  // Index facets by session_id for O(1) lookup
  const facetsBySession = new Map<string, RawFacets>();
  for (const f of facets) {
    facetsBySession.set(f.session_id, f);
  }

  // Build sessions by joining meta + facets
  const sessions: ClaudeCodeSession[] = sessionMetas.map((meta) => {
    const facet = facetsBySession.get(meta.session_id);
    const outcome = facet?.outcome ?? "not_achieved";
    const goalCategories = facet?.goal_categories ?? {};

    return {
      sessionId: meta.session_id,
      projectPath: meta.project_path,
      startTime: meta.start_time,
      durationSecs: meta.duration_minutes * 60,
      inputTokens: meta.input_tokens,
      outputTokens: meta.output_tokens,
      // session-meta carries no model id: the cost cannot be priced (was a Sonnet guess).
      costUsd: null,
      toolCounts: meta.tool_counts,
      languages: meta.languages,
      gitCommits: meta.git_commits,
      gitPushes: meta.git_pushes ?? 0,
      toolErrors: meta.tool_errors,
      linesAdded: meta.lines_added,
      linesRemoved: meta.lines_removed,
      filesModified: meta.files_modified,
      success: isSuccess(outcome),
      taskType: inferTaskType(goalCategories),
      outcome,
      helpfulness: facet?.claude_helpfulness ?? "unknown",
      sessionType: facet?.session_type ?? "unknown",
      goalCategories,
    };
  });

  // Fallback: parse JSONL transcripts for sessions missing from session-meta
  const knownIds = new Set(sessions.map((s) => s.sessionId));
  const transcriptSessions = await parseTranscriptFallback(baseDir, knownIds);
  sessions.push(...transcriptSessions);

  // Parse daily stats from stats cache
  const dailyStats: DailyStats[] = (statsCache?.dailyActivity ?? []).map(
    (d) => ({
      date: d.date,
      messageCount: d.messageCount,
      sessionCount: d.sessionCount,
      toolCallCount: d.toolCallCount,
    }),
  );

  // Parse model usage from stats cache
  const modelUsage: ModelUsageEntry[] = Object.entries(
    statsCache?.modelUsage ?? {},
  ).map(([model, usage]) => ({
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationTokens: usage.cacheCreationInputTokens ?? 0,
    cacheReadTokens: usage.cacheReadInputTokens ?? 0,
  }));

  return { sessions, dailyStats, modelUsage };
}

/**
 * Parse a session from an array of raw JSONL line strings.
 * Exported for testing (fuzz harness, unit tests).
 * Returns a minimal ClaudeCodeSession or null if the input is too malformed.
 * NEVER throws — all errors are swallowed (safety contract for fuzz harness).
 */
export function parseClaudeCodeSession(lines: string[]): ClaudeCodeSession | null {
  try {
    let sessionId = "";
    let projectPath = "";
    let model = "";
    const timestamps: string[] = [];
    const costAccB = newCostAcc();
    let inputTokens = 0;
    let outputTokens = 0;
    const toolCounts: Record<string, number> = {};
    const filesModified = new Set<string>();
    let gitCommits = 0;
    let toolErrors = 0;
    let linesAdded = 0;
    let linesRemoved = 0;
    let runId: string | null = null;

    for (const line of lines) {
      if (!line || !line.trim()) continue;
      // Skip extremely long lines
      if (line.length > 200_000) continue;
      // Strip NUL bytes before parsing
      const sanitized = line.replace(/\x00/g, "");
      let msg: JsonlMessage;
      try {
        msg = JSON.parse(sanitized) as JsonlMessage;
      } catch {
        continue;
      }
      // Guard against non-object payloads
      if (typeof msg !== "object" || msg === null) continue;

      if (!sessionId && msg.sessionId) sessionId = String(msg.sessionId).slice(0, 128);
      if (!projectPath && msg.cwd) projectPath = String(msg.cwd).slice(0, 1024);
      if (msg.timestamp) timestamps.push(String(msg.timestamp));

      // #80: Extract run_id from <arth_run_id> marker in first user message
      if (!runId && msg.type === "user" && msg.message?.role === "user") {
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const text = (typeof block === "object" && block !== null && block.text) ? String(block.text) : "";
            const m = ARTH_RUN_ID_MARKER_RE.exec(text);
            if (m?.[1]) { runId = m[1]; break; }
          }
        }
      }

      if (msg.type === "assistant" && msg.message) {
        if (!model && msg.message.model) model = String(msg.message.model).slice(0, 128);
        const usage = msg.message.usage;
        if (usage) {
          inputTokens += Math.max(0, Number(usage.input_tokens ?? 0));
          outputTokens += Math.max(0, Number(usage.output_tokens ?? 0));
          addRequestCost(costAccB, msg.message.model ? String(msg.message.model).slice(0, 128) : null, usage);
        }
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "object" && block !== null && block.type === "tool_use" && block.name) {
              const name = String(block.name).slice(0, 128);
              toolCounts[name] = (toolCounts[name] ?? 0) + 1;
              const fp = (block.input ?? {})["file_path"] as string | undefined;
              if (fp && typeof fp === "string") filesModified.add(fp.slice(0, 1024));
              const cmd = (block.input ?? {})["command"] as string | undefined;
              if (cmd && typeof cmd === "string" && cmd.includes("git commit")) gitCommits++;
            }
          }
        }
      }
    }

    if (!sessionId) return null;

    const startTime = timestamps[0] ?? new Date().toISOString();
    const endTime = timestamps[timestamps.length - 1] ?? startTime;
    const durationSecs = Math.max(0, (new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000);
    const costUsd = costAccTotal(costAccB);
    const taskType = inferTaskTypeFromTools(toolCounts);

    return {
      sessionId,
      projectPath,
      startTime,
      durationSecs,
      inputTokens,
      outputTokens,
      costUsd,
      toolCounts,
      languages: {},
      gitCommits,
      gitPushes: 0,
      toolErrors,
      linesAdded,
      linesRemoved,
      filesModified: filesModified.size,
      success: false,
      outcome: "not_achieved",
      helpfulness: "unknown",
      sessionType: "unknown",
      goalCategories: {},
      taskType,
      runId,
    };
  } catch {
    return null;
  }
}
