/**
 * Claude Code live session scanner.
 * Extracted from claude-code-parser.ts scanProjectSessions() logic.
 *
 * Features:
 * - Phase segmentation: detects skill invocations, time gaps, and new prompts as phase boundaries
 * - Workflow grouping: assigns workflowId/workflowName from branch names, skill args, plan paths
 * - Merged branch detection: marks sessions on deleted/merged branches
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { execSync } from "node:child_process";
import { priceRequest } from "@arth/shared";
import type { LiveScanner, ScanOptions } from "./types.js";
import type {
  SessionSnapshot,
  SessionPhase,
  SessionFacetsData,
  SubagentSnapshot,
  ToolkitAction,
} from "../parsers/claude-code-parser.js";
import {
  encodeProjectPath,
  inferTaskTypeFromTools,
  ARTH_RUN_ID_MARKER_RE,
  type JsonlMessage,
} from "../parsers/claude-code-parser.js";
import { registerScanner } from "./registry.js";

// ── Session-meta type ────────────────────────────────────────────────────────

interface SessionMetaData {
  session_id: string;
  input_tokens: number;
  output_tokens: number;
  duration_minutes: number;
  files_modified: number;
  tool_counts: Record<string, number>;
}

// ── Phase detection constants ────────────────────────────────────────────────

/** Minimum gap (ms) between timestamps to trigger a new phase */
const PHASE_GAP_MS = 5 * 60 * 1000; // 5 minutes

/** Skills that trigger a new phase when invoked */
const PHASE_SKILLS = new Set(["planning", "implement", "qa", "pr", "scan", "review-pr"]);

/** Skill name → taskType mapping for phase detection */
const SKILL_TO_TASK_TYPE: Record<string, string> = {
  planning: "planning",
  implement: "implementation",
  qa: "testing",
  pr: "pr-creation",
  scan: "research",
  "review-pr": "code-review",
};

/** Short responses that don't indicate a new task */
const CONTINUATION_PATTERNS = /^(yes|y|ok|continue|go|sure|do it|proceed|confirmed|lgtm|looks good|👍|please)/i;

// ── Workflow ID extraction helpers ───────────────────────────────────────────

/**
 * Extract a feature/workflow name from a branch name.
 * feat/task-manager → task-manager, fix/auth-bug → auth-bug, main → null
 */
function extractFeatureFromBranch(branch: string): string | null {
  const match = branch.match(/^(?:feat|feature|fix|bugfix|hotfix|chore|refactor)\/(.*)/);
  return match ? match[1] : null;
}

/** Skill arguments that are modifiers, not feature names */
const SKILL_MODIFIER_ARGS = new Set([
  "full", "commit", "staging", "prod", "status", "check",
  "all", "verbose", "dry-run", "force", "quiet",
]);

/** Skills whose args are never feature names (they take mode/scope, not features) */
const NON_FEATURE_SKILLS = new Set(["qa", "pr", "scan", "review-pr"]);

/**
 * Extract a feature name from skill invocation args.
 * /planning task-manager → task-manager, /implement auth → auth
 * /qa full → null (modifier, not a feature name)
 */
function extractFeatureFromSkillArgs(workflow: ToolkitAction[]): string | null {
  for (const action of workflow) {
    if (action.type === "skill" && PHASE_SKILLS.has(action.name) && action.detail) {
      // Skills like /qa, /pr take modifiers not feature names
      if (NON_FEATURE_SKILLS.has(action.name)) continue;
      // Skill args: first word after the skill name, strip flags
      const arg = action.detail.trim().split(/\s+/)[0];
      if (arg && !arg.startsWith("-") && !SKILL_MODIFIER_ARGS.has(arg.toLowerCase())) return arg;
    }
  }
  return null;
}

/**
 * Extract a feature name from plan file references in modified files.
 * .claude/plans/task-manager.md → task-manager
 */
function extractFeatureFromFiles(modifiedFiles: Set<string>): string | null {
  for (const fp of modifiedFiles) {
    const planMatch = fp.match(/\.claude\/plans\/([^/]+)\.md$/);
    if (planMatch) return planMatch[1];
  }
  return null;
}

/**
 * Determine the workflow ID for a session. Priority:
 * 1. Feature branch name (feat/X → X)
 * 2. Skill args (/planning X → X)
 * 3. Plan file path (.claude/plans/X.md → X)
 * 4. Session ID (standalone/ad-hoc)
 */
function computeWorkflowId(
  branch: string,
  workflow: ToolkitAction[],
  modifiedFiles: Set<string>,
  sessionId: string,
): { workflowId: string; workflowName: string } {
  // 1. Feature branch
  const branchFeature = extractFeatureFromBranch(branch);
  if (branchFeature) {
    return { workflowId: branchFeature, workflowName: branchFeature };
  }

  // 2. Skill args
  const skillFeature = extractFeatureFromSkillArgs(workflow);
  if (skillFeature) {
    return { workflowId: skillFeature, workflowName: skillFeature };
  }

  // 3. Plan file paths
  const planFeature = extractFeatureFromFiles(modifiedFiles);
  if (planFeature) {
    return { workflowId: planFeature, workflowName: planFeature };
  }

  // 4. Standalone — use session ID
  return { workflowId: sessionId, workflowName: "ad-hoc" };
}

/**
 * Extract user prompt text from a JSONL message.
 * Returns null if this is not a user prompt message.
 */
function extractUserPrompt(msg: JsonlMessage): string | null {
  if (msg.type === "queue-operation") {
    const queueMsg = msg as unknown as { content?: string };
    if (queueMsg.content) return queueMsg.content;
  }

  if ((msg.type === "human" || msg.type === "user") && msg.message) {
    const rawContent = (msg.message as unknown as { content?: string | Array<{ type: string; text?: string }> }).content;
    if (typeof rawContent === "string" && rawContent.length > 0) {
      return rawContent;
    }
    if (Array.isArray(rawContent)) {
      for (const block of rawContent) {
        if (block.type === "text" && block.text && !block.text.startsWith("Base directory for this skill")) {
          return block.text;
        }
      }
    }
  }

  // Also check for top-level content on user messages (some formats)
  if (msg.type === "user") {
    const topContent = (msg as unknown as { message?: { role?: string; content?: string | Array<{ type: string; text?: string }> } }).message;
    if (topContent?.role === "user" && typeof topContent.content === "string" && topContent.content.length > 0) {
      return topContent.content;
    }
  }

  return null;
}

/**
 * Infer taskType from a user prompt string (same heuristic as before).
 */
function inferTaskTypeFromPrompt(prompt: string): string | null {
  const lower = prompt.toLowerCase();
  if (lower.startsWith("/planning") || lower.includes("plan ")) return "planning";
  if (lower.startsWith("/implement")) return "implementation";
  if (lower.startsWith("/qa") || lower.includes("test")) return "testing";
  if (lower.includes("code review") || lower.includes("review the")) return "code-review";
  if (lower.startsWith("/pr")) return "pr-creation";
  return null;
}

// ── Session-meta loader ──────────────────────────────────────────────────────

/**
 * Load all session-meta JSON files into a Map keyed by session_id.
 * Claude Code stores pre-computed session stats at:
 *   ~/.claude/usage-data/session-meta/<uuid>.json
 */
async function loadSessionMetaIndex(): Promise<Map<string, SessionMetaData>> {
  const metaDir = join(homedir(), ".claude", "usage-data", "session-meta");
  const index = new Map<string, SessionMetaData>();
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(metaDir, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(metaDir, entry.name), "utf-8");
      const data = JSON.parse(raw) as SessionMetaData;
      if (data.session_id) {
        index.set(data.session_id, data);
      }
    } catch {
      // skip unreadable / malformed files
    }
  }
  return index;
}

// ── Facets loader ──────────────────────────────────────────────────────────

/**
 * Load all facets JSON files into a Map keyed by session_id.
 * Claude Code stores outcome/friction/satisfaction data at:
 *   ~/.claude/usage-data/facets/<uuid>.json
 */
async function loadFacetsIndex(): Promise<Map<string, SessionFacetsData>> {
  const facetsDir = join(homedir(), ".claude", "usage-data", "facets");
  const index = new Map<string, SessionFacetsData>();
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(facetsDir, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(facetsDir, entry.name), "utf-8");
      const data = JSON.parse(raw) as SessionFacetsData;
      if (data.session_id) {
        index.set(data.session_id, data);
      }
    } catch {
      // skip unreadable / malformed files
    }
  }
  return index;
}

// ── File-open detection ──────────────────────────────────────────────────────

/**
 * Check if a file is currently held open by any process.
 * Uses `fuser` which returns exit code 0 if any process has the file open.
 * Falls back to false on any error (missing fuser, permissions, etc.)
 */
function isFileHeldOpen(filePath: string): boolean {
  try {
    execSync(`fuser "${filePath}" 2>/dev/null`, { timeout: 2000, stdio: "pipe" });
    return true; // exit code 0 → file is held open
  } catch {
    return false; // exit code non-zero or error → no process has it open
  }
}

// ── Scanner ──────────────────────────────────────────────────────────────────

class ClaudeCodeScanner implements LiveScanner {
  readonly tool = "claude-code";

  async hasData(projectPath: string): Promise<boolean> {
    const dir = join(homedir(), ".claude", "projects", encodeProjectPath(projectPath));
    try {
      await stat(dir);
      return true;
    } catch {
      return false;
    }
  }

  async scan(projectPath: string, options: ScanOptions): Promise<SessionSnapshot[]> {
    const baseDir = join(homedir(), ".claude");
    const encoded = encodeProjectPath(projectPath);
    const projDir = join(baseDir, "projects", encoded);

    const [sessionMetaIndex, facetsIndex] = await Promise.all([
      loadSessionMetaIndex(),
      loadFacetsIndex(),
    ]);

    let dirEntries: import("node:fs").Dirent[];
    try {
      dirEntries = await readdir(projDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const snapshots: SessionSnapshot[] = [];
    const activeCutoff = Date.now() - options.activeThresholdMs;

    const jsonlFiles = dirEntries
      .filter((d) => d.isFile() && d.name.endsWith(".jsonl"))
      .map((d) => d.name);
    let scanned = 0;

    for (const file of jsonlFiles) {
      if (scanned >= options.maxFiles) break;

      const filePath = join(projDir, file);

      // Skip already-ingested sessions without stat or parse
      if (options.skipSessionIds?.has(basename(file, ".jsonl"))) continue;

      let fileStat;
      try {
        fileStat = await stat(filePath);
        if (fileStat.mtimeMs < options.cutoffMs) continue;
        // Skip ghost sessions (< 5KB, no real work)
        if (fileStat.size < 5000) continue;
      } catch {
        continue;
      }

      scanned++;

      const sessionId = basename(file, ".jsonl");

      // Check if session is active: main file OR any subagent file modified recently
      let latestMtime = fileStat.mtimeMs;
      try {
        const subagentDir = join(projDir, sessionId, "subagents");
        const subFiles = await readdir(subagentDir);
        for (const sf of subFiles) {
          if (!sf.endsWith(".jsonl")) continue;
          try {
            const sfStat = await stat(join(subagentDir, sf));
            if (sfStat.mtimeMs > latestMtime) latestMtime = sfStat.mtimeMs;
          } catch { /* skip */ }
        }
      } catch { /* no subagents dir — that's fine */ }

      // Determine session state:
      //   "active" — recent writes AND file is still open (Claude is actively working)
      //   "idle"   — file is still open but no recent writes (waiting for user input)
      //   "completed" — file not open by any process, session is done
      //
      // We always check fuser for files written in the last 5 minutes.
      // For older files, skip the check — they're definitely completed.
      const FUSER_WINDOW_MS = 5 * 60 * 1000;
      const withinFuserWindow = (Date.now() - fileStat.mtimeMs) < FUSER_WINDOW_MS;
      const recentlyWritten = latestMtime > activeCutoff;
      const fileOpen = withinFuserWindow ? isFileHeldOpen(filePath) : false;

      let sessionStatus: "active" | "idle" | "completed";
      if (recentlyWritten && fileOpen) {
        sessionStatus = "active"; // recent writes + file open — actively working
      } else if (fileOpen) {
        sessionStatus = "idle"; // file open but no recent writes — waiting for input
      } else {
        sessionStatus = "completed"; // file not open — session is done
      }
      const isActive = sessionStatus !== "completed";

      // ── Parse JSONL — collect messages for phase segmentation ──
      let summary = "";
      let model = "";
      let startTime = "";
      let branch = "";
      let toolCalls = 0;
      // Priced per request by exact model id (priceRequest); unpriced requests add nothing.
      let costUsd = 0;
      let pricedRequests = 0;
      let unpricedRequests = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheWriteTokens = 0;
      let cacheReadTokens = 0;
      const toolCounts: Record<string, number> = {};
      const modifiedFiles = new Set<string>();
      const workflow: ToolkitAction[] = [];
      let lineCount = 0;

      // Phase tracking: collect phase boundary events
      interface PhaseBoundary {
        prompt: string;
        taskType: string | null;
        timestamp: string;
        skillName?: string;
        toolCallsBefore: number;
        filesBefore: number;
        costBefore: number;
        workflowIdxBefore: number;
      }
      const phaseBoundaries: PhaseBoundary[] = [];
      let lastTimestamp = "";
      let seenFirstPrompt = false;
      let lastMsgWasToolResult = false;
      /** #80: extracted from <arth_run_id> prompt marker injected by sdk-adapter */
      let runId: string | undefined = undefined;

      try {
        const rl = createInterface({
          input: createReadStream(filePath),
          crlfDelay: Infinity,
        });

        for await (const line of rl) {
          lineCount++;
          // For active sessions, cap at 200 lines (file still being written)
          // For completed, read everything for accurate cost + toolkit counts
          if (isActive && lineCount > 200) {
            rl.close();
            break;
          }
          if (!line.trim() || line.length > 200_000) continue;

          let msg: JsonlMessage;
          try {
            msg = JSON.parse(line) as JsonlMessage;
          } catch {
            continue;
          }

          if (!startTime && msg.timestamp) startTime = msg.timestamp;
          if (!model && msg.type === "assistant" && msg.message?.model) {
            model = msg.message.model;
          }

          // Extract git branch from progress messages (gitBranch field)
          if (!branch) {
            const progressMsg = msg as unknown as { gitBranch?: string };
            if (progressMsg.gitBranch) branch = progressMsg.gitBranch;
          }

          // Capture hook invocations from progress messages
          if (msg.type === "progress") {
            const data = (msg as unknown as { data?: { type?: string; hookName?: string; command?: string } }).data;
            if (data?.type === "hook_progress" && data.hookName) {
              const hookName = data.hookName.split(":").pop() ?? data.hookName;
              if (!workflow.some((w) => w.type === "hook" && w.name === hookName)) {
                workflow.push({
                  type: "hook",
                  name: hookName,
                  detail: data.command?.split("/").pop(),
                  timestamp: msg.timestamp,
                });
              }
            }
          }

          // #80: Extract run_id from <arth_run_id> marker in first user message.
          if (!runId && msg.type === "user" && msg.message?.role === "user") {
            const content = msg.message.content;
            if (Array.isArray(content)) {
              for (const block of content) {
                const text = block.text ?? "";
                const m = ARTH_RUN_ID_MARKER_RE.exec(text);
                if (m?.[1]) { runId = m[1]; break; }
              }
            }
          }

          // ── Phase boundary detection for user messages ──
          const userPrompt = extractUserPrompt(msg);
          if (userPrompt) {
            if (!summary) {
              // Strip the arth_run_id marker from the summary shown to users
              summary = userPrompt.replace(ARTH_RUN_ID_MARKER_RE, "").replace(/^\n/, "").slice(0, 300);
            }

            if (!seenFirstPrompt) {
              // First prompt = start of first phase (not a boundary, it's the initial)
              seenFirstPrompt = true;
            } else {
              // Check phase boundary signals
              let isNewPhase = false;
              let phaseTaskType: string | null = null;

              // Signal 1: Time gap > 5 min since last timestamp
              if (lastTimestamp && msg.timestamp) {
                const gap = new Date(msg.timestamp).getTime() - new Date(lastTimestamp).getTime();
                if (gap > PHASE_GAP_MS) {
                  isNewPhase = true;
                  phaseTaskType = inferTaskTypeFromPrompt(userPrompt);
                }
              }

              // Signal 2: New task prompt (not a short yes/continue, comes after tool results, length > 20)
              if (!isNewPhase && lastMsgWasToolResult && userPrompt.length > 20 && !CONTINUATION_PATTERNS.test(userPrompt.trim())) {
                phaseTaskType = inferTaskTypeFromPrompt(userPrompt);
                if (phaseTaskType) {
                  isNewPhase = true;
                }
              }

              if (isNewPhase) {
                phaseBoundaries.push({
                  prompt: userPrompt.slice(0, 300),
                  taskType: phaseTaskType,
                  timestamp: msg.timestamp ?? lastTimestamp,
                  toolCallsBefore: toolCalls,
                  filesBefore: modifiedFiles.size,
                  costBefore: costUsd,
                  workflowIdxBefore: workflow.length,
                });
              }
            }
            lastMsgWasToolResult = false;
          }

          // Track tool results for phase boundary heuristic
          if (msg.type === "user" && msg.message) {
            const content = (msg.message as unknown as { content?: Array<{ type: string }> }).content;
            if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
              lastMsgWasToolResult = true;
            }
          }

          if (msg.timestamp) lastTimestamp = msg.timestamp;

          // Count tool usage
          if (msg.type === "assistant" && msg.message) {
            const usage = msg.message.usage;
            if (usage) {
              inputTokens += usage.input_tokens ?? 0;
              outputTokens += usage.output_tokens ?? 0;
              cacheWriteTokens += usage.cache_creation_input_tokens ?? 0;
              cacheReadTokens += usage.cache_read_input_tokens ?? 0;
              const p = priceRequest(msg.message.model, {
                input: usage.input_tokens ?? 0,
                output: usage.output_tokens ?? 0,
                cacheCreation: usage.cache_creation_input_tokens ?? 0,
                cacheRead: usage.cache_read_input_tokens ?? 0,
              });
              if (p.usd === null) unpricedRequests++;
              else {
                costUsd += p.usd;
                pricedRequests++;
              }
            }

            const content = msg.message.content;
            if (Array.isArray(content)) {
              for (const block of content) {
                if (block.type === "tool_use" && block.name) {
                  toolCalls++;
                  toolCounts[block.name] = (toolCounts[block.name] ?? 0) + 1;
                  const inp = (block.input ?? {}) as Record<string, unknown>;
                  const fp = inp.file_path as string | undefined;
                  if (fp) modifiedFiles.add(fp);

                  // Capture toolkit workflow actions
                  if (block.name === "Skill") {
                    const skillName = String(inp.skill ?? "unknown");
                    const skillDetail = inp.args ? String(inp.args) : undefined;
                    workflow.push({
                      type: "skill",
                      name: skillName,
                      detail: skillDetail,
                      timestamp: msg.timestamp,
                    });

                    // Signal: Skill invocation triggers a phase boundary
                    if (PHASE_SKILLS.has(skillName) && seenFirstPrompt) {
                      const skillTaskType = SKILL_TO_TASK_TYPE[skillName] ?? null;
                      // Avoid duplicate boundary if we just added one for the same prompt
                      const lastBoundary = phaseBoundaries[phaseBoundaries.length - 1];
                      if (!lastBoundary || lastBoundary.timestamp !== msg.timestamp) {
                        phaseBoundaries.push({
                          prompt: `/${skillName}${skillDetail ? " " + skillDetail : ""}`,
                          taskType: skillTaskType,
                          timestamp: msg.timestamp ?? lastTimestamp,
                          skillName,
                          toolCallsBefore: toolCalls,
                          filesBefore: modifiedFiles.size,
                          costBefore: costUsd,
                          workflowIdxBefore: workflow.length,
                        });
                      }
                    }
                  } else if (block.name === "Task") {
                    workflow.push({
                      type: "agent",
                      name: String(inp.name ?? inp.subagent_type ?? "agent"),
                      detail: String(inp.subagent_type ?? ""),
                      timestamp: msg.timestamp,
                    });
                  }
                }
              }
            }

          }
        }
      } catch {
        // Skip files we can't read
        continue;
      }

      // ── Enrich from session-meta (duration + files only; token counts are inaccurate) ──
      const sessionMeta = sessionMetaIndex.get(sessionId);

      const now = Date.now();
      const startMs = startTime ? new Date(startTime).getTime() : fileStat.birthtimeMs;
      let elapsedSecs = isActive
        ? (now - startMs) / 1000
        : (fileStat.mtimeMs - startMs) / 1000;

      // Override duration from session-meta if available and session is completed
      if (sessionMeta && sessionMeta.duration_minutes > 0 && !isActive) {
        elapsedSecs = sessionMeta.duration_minutes * 60;
      }

      // Only unpriced requests (no registered rate) => no cost, not a guessed one.
      const sessionCostUsd: number | null = pricedRequests === 0 && unpricedRequests > 0 ? null : costUsd;

      // Infer task type: prefer prompt/skill name, fall back to tool usage patterns
      let taskType: string = inferTaskTypeFromTools(toolCounts);
      if (summary) {
        const inferred = inferTaskTypeFromPrompt(summary);
        if (inferred) taskType = inferred;
      }

      // ── Build phases array ──
      const phases: SessionPhase[] = [];
      if (phaseBoundaries.length > 0) {
        // First phase: from session start to first boundary
        const firstBoundary = phaseBoundaries[0];
        phases.push({
          taskType,
          prompt: summary,
          startTime: startTime || new Date(fileStat.birthtimeMs).toISOString(),
          toolCalls: firstBoundary.toolCallsBefore,
          filesModified: firstBoundary.filesBefore,
          costUsd: firstBoundary.costBefore,
          workflow: workflow.slice(0, firstBoundary.workflowIdxBefore),
        });

        // Middle phases: between consecutive boundaries
        for (let i = 0; i < phaseBoundaries.length; i++) {
          const boundary = phaseBoundaries[i];
          const nextBoundary = phaseBoundaries[i + 1];
          const phaseToolCalls = nextBoundary
            ? nextBoundary.toolCallsBefore - boundary.toolCallsBefore
            : toolCalls - boundary.toolCallsBefore;
          const phaseFiles = nextBoundary
            ? nextBoundary.filesBefore - boundary.filesBefore
            : modifiedFiles.size - boundary.filesBefore;
          const phaseCost = nextBoundary
            ? nextBoundary.costBefore - boundary.costBefore
            : costUsd - boundary.costBefore;
          const phaseWorkflow = nextBoundary
            ? workflow.slice(boundary.workflowIdxBefore, nextBoundary.workflowIdxBefore)
            : workflow.slice(boundary.workflowIdxBefore);

          phases.push({
            taskType: boundary.taskType ?? inferTaskTypeFromTools(toolCounts),
            prompt: boundary.prompt,
            startTime: boundary.timestamp,
            toolCalls: phaseToolCalls,
            filesModified: phaseFiles,
            costUsd: phaseCost,
            workflow: phaseWorkflow,
          });
        }
      }

      // ── Compute workflow ID ──
      const { workflowId, workflowName } = computeWorkflowId(
        branch || "main",
        workflow,
        modifiedFiles,
        sessionId,
      );

      // Extract latest activity AND result from session tail.
      // Both active and completed sessions get latestActivity so details persist after stop.
      let latestActivity = "";
      let result = "";
      try {
        const fileSize = fileStat.size;
        const tailSize = Math.min(fileSize, 8192);
        const buf = Buffer.alloc(tailSize);
        const fh = await (await import("fs/promises")).open(filePath, "r");
        await fh.read(buf, 0, tailSize, fileSize - tailSize);
        await fh.close();
        const lines = buf.toString("utf-8").split("\n").filter((l) => l.trim());
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const m = JSON.parse(lines[i]) as JsonlMessage;
            if (m.type === "assistant" && Array.isArray(m.message?.content)) {
              // Extract latestActivity (last tool call or text)
              if (!latestActivity) {
                for (const block of m.message.content) {
                  if (block.type === "tool_use" && block.name) {
                    const inp = (block.input ?? {}) as Record<string, unknown>;
                    const fp = inp.file_path ? String(inp.file_path).split("/").pop() : "";
                    latestActivity = fp ? `${block.name} → ${fp}` : block.name;
                    break;
                  }
                  const b = block as unknown as { type: string; text?: string };
                  if (b.type === "text" && b.text && b.text.length > 10) {
                    latestActivity = b.text.slice(0, 80);
                    break;
                  }
                }
              }
              // Extract result (last substantive assistant text, skip short confirmations)
              if (!result) {
                for (const block of m.message.content) {
                  const b = block as unknown as { type: string; text?: string };
                  if (b.type === "text" && b.text && b.text.length > 20) {
                    result = b.text.slice(0, 500);
                    break;
                  }
                }
              }
              if (latestActivity && result) break;
            }
          } catch { /* skip unparseable tail lines */ }
        }
      } catch { /* skip tail extraction on error */ }

      // Attach facets data if available
      const sessionFacets = facetsIndex.get(sessionId);

      snapshots.push({
        sessionId,
        tool: "claude-code",
        status: sessionStatus,
        startTime: startTime || new Date(fileStat.birthtimeMs).toISOString(),
        elapsedSecs: Math.round(elapsedSecs),
        costUsd: sessionCostUsd,
        taskType,
        summary: summary || "(no prompt captured)",
        toolCalls,
        filesModified: sessionMeta?.files_modified
          ? Math.max(sessionMeta.files_modified, modifiedFiles.size)
          : modifiedFiles.size,
        model: model || "unknown",
        workflow,
        result,
        branch: branch || "main",
        subagents: [],
        latestActivity,
        phases,
        workflowId,
        workflowName,
        merged: false, // set in post-scan pass
        facets: sessionFacets,
        runId,
      });

      // Scan subagents for this session (both active and completed, so details persist)
      await this.scanSubagents(projDir, sessionId, activeCutoff, snapshots);
    }

    // ── Post-scan: merged branch detection ──
    this.detectMergedBranches(projectPath, snapshots);

    // ── Post-scan: group main-branch sessions by temporal proximity + shared feature ──
    this.groupMainBranchSessions(snapshots);

    return snapshots;
  }

  /**
   * Check if branches still exist locally. If a branch was deleted (likely merged),
   * mark all its sessions as merged.
   */
  private detectMergedBranches(projectPath: string, snapshots: SessionSnapshot[]): void {
    const branches = new Set(snapshots.map((s) => s.branch).filter((b) => b && b !== "main" && b !== "master"));
    if (branches.size === 0) return;

    for (const branch of branches) {
      try {
        const result = execSync(`git branch --list "${branch}"`, {
          cwd: projectPath,
          encoding: "utf-8",
          timeout: 3000,
        }).trim();

        if (!result) {
          // Branch doesn't exist locally — mark as merged
          for (const snap of snapshots) {
            if (snap.branch === branch) {
              snap.merged = true;
              if (snap.status !== "active") snap.status = "completed";
            }
          }
        }
      } catch {
        // Git command failed — skip, don't mark as merged
      }
    }
  }

  /**
   * Group main-branch sessions by temporal proximity and shared workflow features.
   * Sessions within 2 hours that share a feature name (from skills/plans) get the same workflowId.
   */
  private groupMainBranchSessions(snapshots: SessionSnapshot[]): void {
    const mainSessions = snapshots.filter(
      (s) => (s.branch === "main" || s.branch === "master") && s.workflowName === "ad-hoc",
    );
    if (mainSessions.length < 2) return;

    // Sort by start time
    mainSessions.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

    for (let i = 1; i < mainSessions.length; i++) {
      const prev = mainSessions[i - 1];
      const curr = mainSessions[i];

      const prevEnd = new Date(prev.startTime).getTime() + prev.elapsedSecs * 1000;
      const currStart = new Date(curr.startTime).getTime();
      const gap = currStart - prevEnd;

      if (gap < TWO_HOURS_MS && prev.workflowId !== prev.sessionId) {
        // Previous session already has a real workflow ID — inherit it
        curr.workflowId = prev.workflowId;
        curr.workflowName = prev.workflowName;
      }
    }
  }

  private async scanSubagents(
    projDir: string,
    sessionId: string,
    activeCutoff: number,
    snapshots: SessionSnapshot[],
  ): Promise<void> {
    try {
      const subagentDir = join(projDir, sessionId, "subagents");
      const subFiles = await readdir(subagentDir);
      const snap = snapshots[snapshots.length - 1];
      for (const sf of subFiles) {
        if (!sf.endsWith(".jsonl")) continue;
        const sfPath = join(subagentDir, sf);
        try {
          const sfStat = await stat(sfPath);
          const sfActive = sfStat.mtimeMs > activeCutoff;
          let lastTool = "";
          let lastFile = "";
          let sfToolCalls = 0;
          const sfFiles = new Set<string>();
          try {
            const tailSize = Math.min(sfStat.size, 4096);
            const buf = Buffer.alloc(tailSize);
            const fh = await (await import("fs/promises")).open(sfPath, "r");
            await fh.read(buf, 0, tailSize, sfStat.size - tailSize);
            await fh.close();
            const lines = buf.toString("utf-8").split("\n").filter((l) => l.trim());
            for (const ln of lines) {
              try {
                const m = JSON.parse(ln) as JsonlMessage;
                if (m.type === "assistant" && Array.isArray(m.message?.content)) {
                  for (const block of m.message.content) {
                    if (block.type === "tool_use" && block.name) {
                      sfToolCalls++;
                      lastTool = block.name;
                      const inp = (block.input ?? {}) as Record<string, unknown>;
                      if (inp.file_path) {
                        lastFile = String(inp.file_path).split("/").pop() ?? "";
                        sfFiles.add(String(inp.file_path));
                      }
                    }
                  }
                }
              } catch { /* skip */ }
            }
          } catch { /* skip tail read */ }

          const sfElapsed = (Date.now() - sfStat.birthtimeMs) / 1000;
          snap.subagents.push({
            id: sf.replace(".jsonl", "").replace("agent-", ""),
            status: sfActive ? "active" : "completed",
            toolCalls: sfToolCalls,
            filesModified: sfFiles.size,
            lastTool,
            lastFile,
            elapsedSecs: Math.round(sfElapsed),
          });
        } catch { /* skip individual subagent */ }
      }
    } catch { /* no subagents dir */ }
  }
}

registerScanner(new ClaudeCodeScanner());
