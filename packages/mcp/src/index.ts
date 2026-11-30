import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { eq } from "drizzle-orm";

import {
  createDb,
  closeDb,
  recordTaskOutcome,
  getTaskTypeScores,
  getRecommendations,
  shouldVerify,
  recordAgentOutcome,
  getAgentScores,
  getBestAgentForTask,
  getSkillScores,
  memoryCitationsFor,
} from "./engine-bridge.js";
import type { TaskOutcome, TaskType, AgentOutcome } from "./engine-bridge.js";
import type { ToolName } from "@arth/shared";
import {
  listProjects,
  parseClaudeCodeLogs,
  parseCodexSessions,
  createSession,
  recordEvent,
  extractPatterns,
  upsertPatterns,
  events,
} from "@arth/engine";

// ─── DB Setup ─────────────────────────────────────────────────────────────────

function getConnectionString(): string {
  return (
    process.env["DATABASE_URL"] ??
    "postgres://arth:arth@localhost:5433/arth_engine"
  );
}

const { db, client } = createDb(getConnectionString());

// Graceful shutdown
process.on("SIGINT", async () => {
  await closeDb(client);
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await closeDb(client);
  process.exit(0);
});

// ─── Advisory Data ────────────────────────────────────────────────────────────

const ROUTING_ADVISORY = `# Triage Routing Rules

## SPEED Test
Before taking any action, score the request:

- S — Scope: 1-2 files = defaults, 3+ = toolkit
- P — Project: Needs CLAUDE.md context? Yes = toolkit agents
- E — Expertise: QA/SRE/design/architecture = toolkit agents
- E — Effort: Multi-turn workflow? PR/deploy = toolkit skills
- D — Dollars: Cheaper model enough? Haiku/Sonnet saves cost

Score: 0-1 → built-in tools. 2+ → toolkit agent or skill.

## Routing Table

| Pattern | Route to | Cost |
|---------|----------|------|
| find/search/where/what files | explore-light (Haiku) | 1x |
| architecture/system design | architect agent | 10x |
| code review | code-reviewer agent | 10x |
| frontend/UI code change | frontend agent (Sonnet) | 10x |
| backend/API code change | python-backend agent (Sonnet) | 10x |
| QA/test validation | /qa skill | 10x |
| SRE/infra/deploy/debug | sre agent (Sonnet) | 10x |
| run tests/lint/build | ops agent (Haiku) | 1x |
| create PR | /pr skill | 1x-10x |
| new feature (multi-layer) | /planning → /implement | team |
| vague/greeting | /onboard skill | 1x |
| architecture/complex reasoning | You (Opus) | 60x — LAST RESORT |
`;

const CONTEXT_ADVISORY = `# Session Context Guidance

At session start, gather project context:
- Current git branch and uncommitted files
- Docker container status (if docker-compose.yml exists)
- Alembic migration status (if migrations exist)
- Active plans in .claude/plans/
- Open PRs and assigned issues (if gh available)

## Agent Context Injection
When spawning agents, inject:
- Branch name and uncommitted count
- Docker running containers
- Active plan name (if any)

Skip context injection for lightweight agents (explore-light, Haiku).
`;

const SAFETY_ADVISORY = `# Safety Rules

## Hard Blocks (NEVER do)
- NEVER run 'railway up' — use git push to deploy instead
- NEVER push directly to main/master — create a PR
- NEVER force push to main/master
- NEVER run pip uninstall — it can break environments
- NEVER run rm -rf on critical directories (/, ~, .git, src, app)
- NEVER run git reset --hard to a different commit (only HEAD is safe)
- NEVER run git clean -fd on root

## Soft Warnings (proceed with care)
- Broad ruff --fix/format scope — consider targeting specific files
- Commands targeting production — verify intent
- Database commands targeting Railway — double-check target
- Installing new packages — will modify lock files

## File Protection
- Lock files (package-lock.json, pnpm-lock.yaml): modify via package manager, not directly
- .env files: may contain secrets, never commit
- Migration files: do not modify existing ones, create new
- CI/CD configs: changes may affect pipelines
`;

const QUALITY_ADVISORY = `# Quality Gates

## Minimum Standards
- 80% code coverage for all new code
- 100% coverage for security-critical paths (auth, payments, data access)
- All PRs must include tests for new functionality
- No PR merges with failing tests

## Pre-PR Checklist
### Security
- No secrets/API keys in code
- All user input validated and sanitized
- Authentication checked on all protected routes
- Authorization verified for resource access
- SQL queries use parameterization

### Testing
- Unit tests for new functions/components
- Integration tests for API endpoints
- Edge cases covered
- Coverage meets threshold (80%+)
- All tests pass locally

### Code Quality
- No any types in TypeScript (use unknown)
- Type hints on all public Python functions
- No console.log/print in production code
- Error handling is comprehensive
`;

// ─── MCP Server ───────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "arth-intelligence",
  version: "0.1.0",
});

// ─── Resources ────────────────────────────────────────────────────────────────

// 1. arth://project/{id}/context
server.resource(
  "project-context",
  new ResourceTemplate("arth://project/{id}/context", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              projectId,
              note: "Project config and tech stack. Query engine for actual project data.",
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// 2. arth://project/{id}/scores
server.resource(
  "project-scores",
  new ResourceTemplate("arth://project/{id}/scores", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;
    const scores = await getTaskTypeScores(db, "implementation", projectId ?? undefined);

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ projectId, scores }, null, 2),
        },
      ],
    };
  },
);

// 3. arth://project/{id}/recommendations
server.resource(
  "project-recommendations",
  new ResourceTemplate("arth://project/{id}/recommendations", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;

    const installedTools: ToolName[] = [
      "claude-code",
      "codex-cli",
      "gemini-cli",
      "cursor",
      "kiro",
    ];

    const recommendations = await getRecommendations(
      db,
      projectId ?? "global",
      installedTools,
    );

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ projectId, recommendations }, null, 2),
        },
      ],
    };
  },
);

// 4. arth://project/{id}/patterns
server.resource(
  "project-patterns",
  new ResourceTemplate("arth://project/{id}/patterns", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              projectId,
              patterns: [],
              note: "Pattern data from engine learning system",
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// 5. arth://project/{id}/agent-scores
server.resource(
  "project-agent-scores",
  new ResourceTemplate("arth://project/{id}/agent-scores", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;

    // Return all agent score rows for all agents in this project
    const agentNames = [
      "architect", "frontend", "python-backend", "qa", "sre",
      "code-reviewer", "ops", "qa-domain", "qa-e2e",
    ];

    const allScores: Record<string, unknown[]> = {};
    for (const agentName of agentNames) {
      const scores = await getAgentScores(db, agentName, projectId ?? undefined);
      if (scores.length > 0) {
        allScores[agentName] = scores;
      }
    }

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ projectId, agentScores: allScores }, null, 2),
        },
      ],
    };
  },
);

// 6. arth://project/{id}/skill-scores
server.resource(
  "project-skill-scores",
  new ResourceTemplate("arth://project/{id}/skill-scores", { list: undefined }),
  async (uri, { id }) => {
    const projectId = Array.isArray(id) ? id[0] : id;

    const skillNames = [
      "planning", "implement", "qa", "pr", "sre", "ci-fix",
      "autopilot", "scan", "restart", "issue",
    ];

    const allScores: Record<string, unknown[]> = {};
    for (const skillName of skillNames) {
      const scores = await getSkillScores(db, skillName, projectId ?? undefined);
      if (scores.length > 0) {
        allScores[skillName] = scores;
      }
    }

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ projectId, skillScores: allScores }, null, 2),
        },
      ],
    };
  },
);

// 7. arth://advisories/routing
server.resource(
  "routing-advisory",
  "arth://advisories/routing",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: ROUTING_ADVISORY,
      },
    ],
  }),
);

// 8. arth://advisories/context
server.resource(
  "context-advisory",
  "arth://advisories/context",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: CONTEXT_ADVISORY,
      },
    ],
  }),
);

// 9. arth://advisories/safety
server.resource(
  "safety-advisory",
  "arth://advisories/safety",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: SAFETY_ADVISORY,
      },
    ],
  }),
);

// 10. arth://advisories/quality
server.resource(
  "quality-advisory",
  "arth://advisories/quality",
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: QUALITY_ADVISORY,
      },
    ],
  }),
);

// ─── Tools ────────────────────────────────────────────────────────────────────

// 1. record_outcome
server.tool(
  "record_outcome",
  "Record a task outcome to update tool intelligence scores",
  {
    tool: z.string().describe("AI tool name (claude-code, codex-cli, gemini-cli, cursor, kiro)"),
    taskType: z.enum([
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "research",
      "refactoring",
    ]).describe("Type of task performed"),
    projectId: z.string().optional().describe("Project identifier"),
    success: z.boolean().describe("Whether the task succeeded"),
    reverted: z.boolean().default(false).describe("Whether the outcome was reverted"),
    costUsd: z.number().default(0).describe("Cost in USD"),
    durationSecs: z.number().default(0).describe("Duration in seconds"),
    gatesPassed: z.number().int().default(0).describe("Number of quality gates passed"),
    gatesTotal: z.number().int().default(0).describe("Total quality gates checked"),
  },
  async (params) => {
    const outcome: TaskOutcome = {
      tool: params.tool as ToolName,
      taskType: params.taskType as TaskType,
      projectId: params.projectId,
      success: params.success,
      reverted: params.reverted,
      costUsd: params.costUsd,
      durationSecs: params.durationSecs,
      gatesPassed: params.gatesPassed,
      gatesTotal: params.gatesTotal,
    };

    try {
      await recordTaskOutcome(db, outcome);
      return {
        content: [
          {
            type: "text" as const,
            text: `Recorded outcome for ${params.tool} on ${params.taskType}: ${params.success ? "success" : "failure"}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error recording outcome: ${String(err)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

// 2. get_recommendation
server.tool(
  "get_recommendation",
  "Get tool recommendations for a project based on historical performance",
  {
    projectId: z.string().describe("Project identifier"),
    installedTools: z
      .array(z.string())
      .optional()
      .describe("List of installed tools to consider"),
  },
  async (params) => {
    const tools: ToolName[] = (params.installedTools as ToolName[]) ?? [
      "claude-code",
      "codex-cli",
      "gemini-cli",
      "cursor",
      "kiro",
    ];

    const recommendations = await getRecommendations(db, params.projectId, tools);

    // Phase 3 (integration plan): attach top-N arth-memory citations so the
    // recommendation carries its remembered evidence. Empty (and the response
    // stays a plain array) whenever memory is off/unreachable — fail-open.
    const memoryCitations = await memoryCitationsFor(
      "recommendation", params.projectId,
    ).catch(() => []);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            memoryCitations.length ? { recommendations, memoryCitations } : recommendations,
            null,
            2,
          ),
        },
      ],
    };
  },
);

// 3. record_agent_outcome
server.tool(
  "record_agent_outcome",
  "Record an agent task outcome to update agent intelligence scores",
  {
    agentName: z.string().describe("Agent name (e.g. architect, qa, frontend, python-backend)"),
    taskType: z.enum([
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "research",
      "refactoring",
    ]).describe("Type of task performed"),
    projectId: z.string().optional().describe("Project identifier"),
    success: z.boolean().describe("Whether the task succeeded"),
    reverted: z.boolean().default(false).describe("Whether the outcome was reverted"),
    costUsd: z.number().default(0).describe("Cost in USD"),
    durationSecs: z.number().default(0).describe("Duration in seconds"),
    gatesPassed: z.number().int().default(0).describe("Number of quality gates passed"),
    gatesTotal: z.number().int().default(0).describe("Total quality gates checked"),
  },
  async (params) => {
    const outcome: AgentOutcome = {
      agentName: params.agentName,
      taskType: params.taskType as TaskType,
      projectId: params.projectId,
      success: params.success,
      reverted: params.reverted,
      costUsd: params.costUsd,
      durationSecs: params.durationSecs,
      gatesPassed: params.gatesPassed,
      gatesTotal: params.gatesTotal,
    };

    try {
      await recordAgentOutcome(db, outcome);
      return {
        content: [
          {
            type: "text" as const,
            text: `Recorded agent outcome for ${params.agentName} on ${params.taskType}: ${params.success ? "success" : "failure"}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error recording agent outcome: ${String(err)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

// 5. get_agent_recommendation
server.tool(
  "get_agent_recommendation",
  "Get the best agent for a specific task type based on historical performance",
  {
    taskType: z.enum([
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "research",
      "refactoring",
    ]).describe("Task type to get recommendation for"),
    projectId: z.string().optional().describe("Project identifier"),
    minRuns: z.number().int().default(3).describe("Minimum observations required for recommendation"),
  },
  async (params) => {
    const best = await getBestAgentForTask(
      db,
      params.taskType as TaskType,
      params.projectId,
      params.minRuns,
    );

    if (!best) {
      return {
        content: [
          {
            type: "text" as const,
            text: `No agent recommendation available for ${params.taskType} (insufficient data — need at least ${params.minRuns} runs).`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(best, null, 2),
        },
      ],
    };
  },
);

// 6. should_verify
server.tool(
  "should_verify",
  "Check if a task output should be verified by a second tool",
  {
    tool: z.string().describe("Tool that performed the work"),
    taskType: z.enum([
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "research",
      "refactoring",
    ]).describe("Type of task performed"),
    riskScore: z
      .number()
      .min(1)
      .max(10)
      .describe("Risk score 1-10 for this task"),
    projectId: z.string().optional().describe("Project identifier"),
  },
  async (params) => {
    const decision = await shouldVerify(
      db,
      params.tool as ToolName,
      params.taskType as TaskType,
      params.riskScore,
      params.projectId,
    );

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(decision, null, 2),
        },
      ],
    };
  },
);

// ─── Task Context Resource ───────────────────────────────────────────────────

// arth://tasks/{id}/context (kept as placeholder — task queue removed)
server.resource(
  "pending-tasks",
  "arth://tasks/pending",
  async (uri) => {
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify([], null, 2),
        },
      ],
    };
  },
);


// ─── Auto-Ingest ──────────────────────────────────────────────────────────────

const INGEST_INTERVAL_MS = 60_000; // 60 seconds
let lastIngestTime: string | null = null;

async function getIngestedSessionIds(): Promise<Set<string>> {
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

async function detectGitRemote(dirPath: string): Promise<string | null> {
  try {
    const { execSync } = await import("node:child_process");
    const result = execSync("git remote get-url origin", {
      cwd: dirPath,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return result || null;
  } catch {
    return null;
  }
}

async function resolveProject(sessionPath: string): Promise<string | null> {
  const os = await import("node:os");
  const allProjects = await listProjects(db);
  const normalized = sessionPath.replace(/^~/, os.homedir());

  // 1. Exact match
  const exact = allProjects.find(
    (p) =>
      p.path === sessionPath ||
      p.path === normalized ||
      p.path.replace(/^~/, os.homedir()) === normalized,
  );
  if (exact) return exact.id;

  // 2. Prefix match (subdirs/worktrees)
  const prefix = allProjects.find((p) => {
    const projPath = p.path.replace(/^~/, os.homedir());
    return normalized.startsWith(projPath + "/");
  });
  if (prefix) return prefix.id;

  // 3. Git remote match
  const sessionRemote = await detectGitRemote(normalized);
  if (sessionRemote) {
    const remoteMatch = allProjects.find(
      (p) => p.gitRemote && p.gitRemote === sessionRemote,
    );
    if (remoteMatch) return remoteMatch.id;
  }

  return null;
}

async function autoIngest(): Promise<void> {
  try {
    const allProjects = await listProjects(db);
    if (allProjects.length === 0) return; // No projects registered, nothing to ingest

    const alreadyIngested = await getIngestedSessionIds();

    // Ingest Claude Code sessions
    const ccResult = await parseClaudeCodeLogs();
    let ccIngested = 0;
    for (const session of ccResult.sessions) {
      if (alreadyIngested.has(session.sessionId)) continue;

      const projectId = await resolveProject(session.projectPath);
      if (!projectId) continue;

      const engineSessionId = await createSession(db, {
        projectId,
        tool: "claude-code" as ToolName,
        status: "completed",
      });

      await recordTaskOutcome(db, {
        tool: "claude-code" as ToolName,
        taskType: session.taskType as TaskType,
        projectId,
        success: session.success,
        reverted: false,
        costUsd: session.costUsd,
        durationSecs: session.durationSecs,
        gatesPassed: session.success ? 3 : 1,
        gatesTotal: 3,
      });

      await recordEvent(db, {
        sessionId: engineSessionId,
        type: "ingestion_record",
        data: { sessionId: session.sessionId, ingestedAt: new Date().toISOString() },
      });

      ccIngested++;
    }

    // Ingest Codex sessions
    const codexSessions = await parseCodexSessions();
    let codexIngested = 0;
    for (const session of codexSessions) {
      if (alreadyIngested.has(session.sessionId)) continue;

      const projectId = await resolveProject(session.cwd);
      if (!projectId) continue;

      const engineSessionId = await createSession(db, {
        projectId,
        tool: "codex-cli" as ToolName,
        status: session.status === "failed" ? "errored" : session.completed ? "completed" : "idle",
        totalCost: null,
      });

      // A completed turn is not an independently verified task outcome.

      await recordEvent(db, {
        sessionId: engineSessionId,
        type: "ingestion_record",
        data: { sessionId: session.sessionId, ingestedAt: new Date().toISOString() },
      });

      codexIngested++;
    }

    // Extract patterns if we ingested anything
    if (ccIngested + codexIngested > 0) {
      const patternsFound = await extractPatterns(db);
      if (patternsFound.length > 0) {
        await upsertPatterns(db, patternsFound);
      }
    }

    lastIngestTime = new Date().toISOString();

    if (ccIngested + codexIngested > 0) {
      process.stderr.write(
        `[arth] Auto-ingested ${ccIngested} Claude Code + ${codexIngested} Codex sessions\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`[arth] Auto-ingest error: ${String(err)}\n`);
  }
}

// Run immediately on startup, then every 60 seconds
autoIngest();
const ingestTimer = setInterval(autoIngest, INGEST_INTERVAL_MS);

// Clean up timer on shutdown
process.on("SIGINT", () => clearInterval(ingestTimer));
process.on("SIGTERM", () => clearInterval(ingestTimer));

// ─── Start Server ─────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
server.connect(transport).catch((err: unknown) => {
  process.stderr.write(`MCP server error: ${String(err)}\n`);
  process.exit(1);
});
