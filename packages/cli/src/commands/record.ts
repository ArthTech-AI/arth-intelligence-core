import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import {
  createDb,
  closeDb,
  listProjects,
  createSession,
  recordEvent,
  recordTaskOutcome,
  recordAgentOutcome,
  recordSkillOutcome,
  recordHookOutcome,
  ingestSessionFacets,
  parseCodexSessions,
  extractPatterns,
  upsertPatterns,
  scanAllSessions,
  computeSessionMetrics,
  events,
} from "@arth/engine";
import type { TaskType, SessionSnapshot } from "@arth/engine";
import type { ToolName } from "@arth/shared";
import { detectGitRemote } from "../utils.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Resolve a session path to a registered project.
 * Matches by: exact path, path prefix (subdirs/worktrees), or git remote.
 * Returns null if no registered project matches — the session is skipped.
 */
async function resolveProject(
  db: ReturnType<typeof createDb>["db"],
  sessionPath: string,
): Promise<string | null> {
  const projects = await listProjects(db);
  const normalized = sessionPath.replace(/^~/, os.homedir());

  // 1. Exact path match
  const exact = projects.find(
    (p) =>
      p.path === sessionPath ||
      p.path === normalized ||
      p.path.replace(/^~/, os.homedir()) === normalized,
  );
  if (exact) return exact.id;

  // 2. Path prefix match — session path starts with a registered project path
  //    Handles subdirectories (my-project/backend) and worktrees (.claude/worktrees/...)
  const prefix = projects.find((p) => {
    const projPath = p.path.replace(/^~/, os.homedir());
    return normalized.startsWith(projPath + "/");
  });
  if (prefix) return prefix.id;

  // 3. Git remote match — same repo but different path (e.g. worktree)
  const sessionRemote = detectGitRemote(normalized);
  if (sessionRemote) {
    const remoteMatch = projects.find(
      (p) => p.gitRemote && p.gitRemote === sessionRemote,
    );
    if (remoteMatch) return remoteMatch.id;
  }

  return null;
}

async function getIngestedSessionIds(
  db: ReturnType<typeof createDb>["db"],
): Promise<Set<string>> {
  // We track ingested sessions via events with type "ingestion_record"
  const rows = await db
    .select({ data: events.data })
    .from(events)
    .where(eq(events.type, "ingestion_record"));

  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data) as { sessionId?: string };
      if (parsed.sessionId) ids.add(parsed.sessionId);
    } catch {
      // skip
    }
  }
  return ids;
}

async function markIngested(
  db: ReturnType<typeof createDb>["db"],
  sessionId: string,
  engineSessionId: string,
) {
  await recordEvent(db, {
    sessionId: engineSessionId,
    type: "ingestion_record",
    data: { sessionId, ingestedAt: new Date().toISOString() },
  });
}

// ─── Success inference for sessions without facets ───────────────────────────

export function inferSessionSuccess(session: SessionSnapshot): boolean {
  if (session.status === "failed") return false;
  const hasToolCalls = session.toolCalls > 2;
  const hasWrites = session.filesModified > 0;
  const hasResult = session.result.length > 20;
  if (session.taskType === "planning" || session.taskType === "code-review" || session.taskType === "research") {
    return hasToolCalls && hasResult;
  }
  if (session.tool === "codex-cli") {
    return hasToolCalls && hasResult;
  }
  return hasToolCalls && hasWrites;
}

// ─── Shared ingestion logic for a single session snapshot ────────────────────

async function ingestSnapshot(
  db: ReturnType<typeof createDb>["db"],
  session: SessionSnapshot,
  projectId: string,
  projectPath: string,
): Promise<number | null> {
  const success = session.facets
    ? (session.facets.outcome === "fully_achieved" || session.facets.outcome === "mostly_achieved")
    : inferSessionSuccess(session);

  const metrics = computeSessionMetrics(session, projectPath);
  const taskType = session.taskType as TaskType;

  const endTime = session.elapsedSecs > 0
    ? new Date(new Date(session.startTime).getTime() + session.elapsedSecs * 1000).toISOString()
    : null;

  const engineSessionId = await createSession(db, {
    projectId,
    tool: session.tool as ToolName,
    status: "completed",
    startedAt: session.startTime,
    endedAt: endTime ?? undefined,
    totalCost: session.costUsd,
  });

  if (session.costUsd !== null && session.tool !== "codex-cli") await recordTaskOutcome(db, {
    tool: session.tool as ToolName,
    taskType,
    projectId,
    success,
    reverted: metrics.reverted,
    costUsd: session.costUsd,
    durationSecs: session.elapsedSecs,
    gatesPassed: metrics.gatesPassed,
    gatesTotal: metrics.gatesTotal,
  });

  // Score agents, skills, hooks from session workflow
  const uniqueAgents = [...new Set(session.workflow.filter((w) => w.type === "agent").map((a) => a.name))];
  const uniqueSkills = [...new Set(session.workflow.filter((w) => w.type === "skill").map((s) => s.name))];
  const uniqueHooks = [...new Set(session.workflow.filter((w) => w.type === "hook").map((h) => h.name))];

  for (const agentName of session.costUsd === null ? [] : uniqueAgents) {
    await recordAgentOutcome(db, {
      agentName,
      taskType,
      projectId,
      success,
      reverted: metrics.reverted,
      costUsd: (session.costUsd ?? 0) / Math.max(uniqueAgents.length, 1),
      durationSecs: session.elapsedSecs / Math.max(uniqueAgents.length, 1),
      gatesPassed: metrics.gatesPassed,
      gatesTotal: metrics.gatesTotal,
    });
  }

  for (const skillName of uniqueSkills) {
    await recordSkillOutcome(db, {
      skillName,
      mode: "guided",
      taskType,
      projectId,
      success,
    });
  }

  for (const hookName of uniqueHooks) {
    await recordHookOutcome(db, {
      hookName,
      projectId,
      sessionPresent: true,
      sessionSuccess: success,
    });
  }

  if (session.facets) {
    await ingestSessionFacets(db, {
      sessionId: session.sessionId,
      projectId,
      outcome: session.facets.outcome,
      sessionType: session.facets.session_type,
      claudeHelpfulness: session.facets.claude_helpfulness,
      briefSummary: session.facets.brief_summary,
      underlyingGoal: session.facets.underlying_goal,
      primarySuccess: session.facets.primary_success,
      goalCategories: session.facets.goal_categories,
      frictionCounts: session.facets.friction_counts,
      satisfactionCounts: session.facets.user_satisfaction_counts,
    });
  }

  await recordEvent(db, {
    sessionId: engineSessionId,
    type: "ingestion_record",
    data: {
      sessionId: session.sessionId,
      tool: session.tool,
      gates: metrics.gates,
      reverted: metrics.reverted,
      revertEvidence: metrics.revertEvidence,
      hasFacets: !!session.facets,
      agentsScored: uniqueAgents,
      skillsScored: uniqueSkills,
      hooksScored: uniqueHooks,
      ingestedAt: new Date().toISOString(),
    },
  });

  return session.costUsd;
}

// ─── Claude Code Ingestion ───────────────────────────────────────────────────

async function ingestClaudeCode(
  db: ReturnType<typeof createDb>["db"],
  opts: { since?: string; project?: string; dryRun: boolean },
) {
  const spinner = ora("Scanning Claude Code sessions...").start();

  // Get registered projects to scan
  const registeredProjects = await listProjects(db);
  const alreadyIngested = await getIngestedSessionIds(db);

  // Filter projects if --project specified
  let projectsToScan = registeredProjects;
  if (opts.project) {
    const normalized = opts.project.replace(/^~/, os.homedir());
    projectsToScan = registeredProjects.filter(
      (p) =>
        p.path === opts.project ||
        p.path === normalized ||
        p.path.replace(/^~/, os.homedir()) === normalized ||
        p.path.includes(path.basename(normalized)),
    );
    if (projectsToScan.length === 0) {
      spinner.fail(`No registered project matches "${opts.project}"`);
      return { ingested: 0, skipped: 0, cost: 0 };
    }
  }

  // Scan each project using the scanner (same code path as dashboard)
  let allNew: Array<{ session: SessionSnapshot; projectId: string; projectPath: string }> = [];

  for (const project of projectsToScan) {
    const snapshots = await scanAllSessions(project.path, {
      cutoffMs: opts.since ? new Date(opts.since).getTime() : 0,
      maxFiles: 500,
    });

    const completed = snapshots.filter(
      (s) => s.status === "completed" && s.tool === "claude-code" && !alreadyIngested.has(s.sessionId),
    );

    for (const session of completed) {
      allNew.push({ session, projectId: project.id, projectPath: project.path });
    }
  }

  spinner.text = `Found ${allNew.length} new sessions across ${projectsToScan.length} projects`;

  if (opts.dryRun) {
    spinner.succeed(`[dry-run] Would ingest ${allNew.length} Claude Code sessions`);
    for (const { session } of allNew) {
      const hasFacets = session.facets ? chalk.green("facets") : chalk.dim("no-facets");
      console.log(
        chalk.dim(`  ${session.sessionId.slice(0, 8)}  ${session.taskType}  $${session.costUsd?.toFixed(4) ?? "unknown"}  ${hasFacets}`),
      );
    }
    return { ingested: 0, skipped: allNew.length, cost: 0 };
  }

  let totalCost = 0;
  let ingested = 0;

  for (const { session, projectId, projectPath } of allNew) {
    totalCost += (await ingestSnapshot(db, session, projectId, projectPath)) ?? 0;
    ingested++;
  }

  const withFacets = allNew.filter(({ session }) => !!session.facets).length;
  spinner.succeed(
    `Ingested ${ingested} Claude Code sessions ($${totalCost.toFixed(4)} cost, ${withFacets} with facets)`,
  );

  return { ingested, skipped: 0, cost: totalCost };
}

// ─── Codex CLI Ingestion ─────────────────────────────────────────────────────

async function ingestCodex(
  db: ReturnType<typeof createDb>["db"],
  opts: { since?: string; dryRun: boolean },
) {
  const spinner = ora("Parsing Codex CLI sessions...").start();

  let sessions = await parseCodexSessions();

  // Filter by --since
  if (opts.since) {
    const sinceDate = new Date(opts.since);
    sessions = sessions.filter((s) => new Date(s.startTime) >= sinceDate);
  }

  spinner.text = `Found ${sessions.length} sessions`;

  if (opts.dryRun) {
    spinner.succeed(`[dry-run] Would ingest ${sessions.length} Codex sessions`);
    for (const s of sessions) {
      console.log(
        chalk.dim(`  ${s.sessionId.slice(0, 8)}  ${s.cwd}  unknown  ${s.completed ? chalk.green("done") : chalk.yellow("partial")}`),
      );
    }
    return { ingested: 0, skipped: sessions.length, cost: 0 };
  }

  const alreadyIngested = await getIngestedSessionIds(db);
  const newSessions = sessions.filter((s) => !alreadyIngested.has(s.sessionId));

  spinner.text = `Ingesting ${newSessions.length} new sessions`;

  const totalCost = 0;
  let skippedUnmatched = 0;

  for (const session of newSessions) {
    const projectId = await resolveProject(db, session.cwd);

    if (!projectId) {
      skippedUnmatched++;
      continue;
    }

    const engineSessionId = await createSession(db, {
      projectId,
      tool: "codex-cli" as ToolName,
      status: session.status === "failed" ? "errored" : session.completed ? "completed" : "idle",
      totalCost: null,
    });

    // A completed turn is not an independently verified task outcome.

    await markIngested(db, session.sessionId, engineSessionId);
  }

  const ingested = newSessions.length - skippedUnmatched;
  spinner.succeed(
    `Ingested ${ingested} Codex sessions (cost unknown)`,
  );
  if (skippedUnmatched > 0) {
    console.log(
      chalk.dim(`  Skipped ${skippedUnmatched} sessions from unregistered projects`),
    );
  }

  return {
    ingested,
    skipped: sessions.length - newSessions.length,
    cost: totalCost,
  };
}

// ─── Manual Recording ────────────────────────────────────────────────────────

async function recordManual(
  db: ReturnType<typeof createDb>["db"],
  opts: {
    tool: string;
    taskType: string;
    success: boolean;
    cost?: number;
    duration?: number;
    project?: string;
  },
) {
  const spinner = ora("Recording manual outcome...").start();

  let projectId: string | undefined;
  if (opts.project) {
    const resolved = await resolveProject(db, opts.project);
    if (!resolved) {
      spinner.fail(`No registered project matches "${opts.project}". Register it first with \`arth add\`.`);
      return;
    }
    projectId = resolved;
  }

  await recordTaskOutcome(db, {
    tool: opts.tool as ToolName,
    taskType: opts.taskType as TaskType,
    projectId,
    success: opts.success,
    reverted: false,
    costUsd: opts.cost ?? 0,
    durationSecs: opts.duration ?? 0,
    gatesPassed: opts.success ? 3 : 0,
    gatesTotal: 3,
  });

  spinner.succeed(
    `Recorded ${opts.tool} ${opts.taskType} outcome: ${opts.success ? chalk.green("success") : chalk.red("fail")}`,
  );
}

// ─── Pattern Extraction ──────────────────────────────────────────────────────

async function runPatternExtraction(db: ReturnType<typeof createDb>["db"]) {
  const spinner = ora("Extracting patterns...").start();
  const patterns = await extractPatterns(db);
  if (patterns.length === 0) {
    spinner.info("No new patterns found (need more data)");
    return;
  }
  const result = await upsertPatterns(db, patterns);
  spinner.succeed(
    `Patterns: ${result.created} created, ${result.updated} updated`,
  );
}

// ─── Command Registration ────────────────────────────────────────────────────

export function registerRecordCommand(program: Command): void {
  const record = program
    .command("record")
    .description("Ingest tool logs and record task outcomes");

  // arth record claude-code
  record
    .command("claude-code")
    .description("Ingest Claude Code session logs")
    .option("--since <date>", "Only ingest sessions after this date")
    .option("--project <path>", "Filter to a specific project path")
    .option("--dry-run", "Show what would be ingested without writing", false)
    .action(async (opts) => {
      const { db, client } = createDb(DATABASE_URL);
      try {
        await ingestClaudeCode(db, {
          since: opts.since as string | undefined,
          project: opts.project as string | undefined,
          dryRun: opts.dryRun as boolean,
        });
        if (!opts.dryRun) {
          await runPatternExtraction(db);
        }
      } finally {
        await closeDb(client);
      }
    });

  // arth record codex
  record
    .command("codex")
    .description("Ingest Codex CLI session logs")
    .option("--since <date>", "Only ingest sessions after this date")
    .option("--dry-run", "Show what would be ingested without writing", false)
    .action(async (opts) => {
      const { db, client } = createDb(DATABASE_URL);
      try {
        await ingestCodex(db, {
          since: opts.since as string | undefined,
          dryRun: opts.dryRun as boolean,
        });
        if (!opts.dryRun) {
          await runPatternExtraction(db);
        }
      } finally {
        await closeDb(client);
      }
    });

  // arth record all
  record
    .command("all")
    .description("Ingest all available tool logs")
    .option("--since <date>", "Only ingest sessions after this date")
    .option("--dry-run", "Show what would be ingested without writing", false)
    .action(async (opts) => {
      const { db, client } = createDb(DATABASE_URL);
      try {
        console.log(chalk.cyan.bold("\n  Arth Record — All Tools\n"));

        const ccResult = await ingestClaudeCode(db, {
          since: opts.since as string | undefined,
          dryRun: opts.dryRun as boolean,
        });

        const codexResult = await ingestCodex(db, {
          since: opts.since as string | undefined,
          dryRun: opts.dryRun as boolean,
        });

        if (!opts.dryRun) {
          await runPatternExtraction(db);
        }

        const totalIngested = ccResult.ingested + codexResult.ingested;
        const totalCost = ccResult.cost + codexResult.cost;
        console.log(
          chalk.cyan(
            `\n  Total: ${totalIngested} sessions, $${totalCost.toFixed(4)} known cost; Codex cost unknown\n`,
          ),
        );
      } finally {
        await closeDb(client);
      }
    });

  // arth record manual
  record
    .command("manual")
    .description("Manually record a task outcome")
    .requiredOption("--tool <name>", "Tool name (claude-code, cursor, codex-cli, gemini-cli, kiro)")
    .requiredOption("--task-type <type>", "Task type (planning, implementation, testing, code-review, pr-creation, research, refactoring)")
    .option("--success", "Mark as successful", false)
    .option("--cost <usd>", "Cost in USD", parseFloat)
    .option("--duration <secs>", "Duration in seconds", parseFloat)
    .option("--project <id>", "Project path or ID")
    .action(async (opts) => {
      const { db, client } = createDb(DATABASE_URL);
      try {
        await recordManual(db, {
          tool: opts.tool as string,
          taskType: opts.taskType as string,
          success: opts.success as boolean,
          cost: opts.cost as number | undefined,
          duration: opts.duration as number | undefined,
          project: opts.project as string | undefined,
        });
      } finally {
        await closeDb(client);
      }
    });
}
