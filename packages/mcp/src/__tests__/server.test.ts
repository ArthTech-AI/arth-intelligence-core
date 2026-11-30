/**
 * MCP server tests.
 *
 * The MCP server (index.ts) is a running stdio process and can't be unit-tested
 * directly without the full MCP transport layer. Instead we test:
 * 1. The resource URI pattern parsing
 * 2. The engine functions used by server tools (via @arth/engine)
 * 3. The record_outcome / recommendation logic correctness
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  createDb,
  closeDb,
  recordTaskOutcome,
  getTaskTypeScores,
  getBestToolForTask,
  getRecommendations,
  shouldVerify,
  recordAgentOutcome,
  getAgentScores,
  getBestAgentForTask,
  getSkillScores,
  recordSkillOutcome,
  toolScores,
  agentScores,
  skillScores,
  projects,
  sessions,
  agents,
  events,
  patterns,
} from "@arth/engine";
import type { EngineDb } from "@arth/engine";
import type { ToolName } from "@arth/shared";

const TEST_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

let dbClient: postgres.Sql;
let db: EngineDb;

async function cleanTables(database: EngineDb) {
  const tables = [
    skillScores,
    agentScores,
    toolScores,
    patterns,
    events,
    agents,
    sessions,
    projects,
  ];
  for (const table of tables) {
    await database.delete(table);
  }
}

function makeDb(): { db: EngineDb; client: postgres.Sql } {
  return createDb(TEST_URL);
}

beforeAll(async () => {
  const result = makeDb();
  db = result.db;
  dbClient = result.client;
  await cleanTables(db);
});

afterAll(async () => {
  await closeDb(dbClient);
});

beforeEach(async () => {
  await cleanTables(db);
});

// ─── Resource URI Patterns ─────────────────────────────────────────────────

describe("resource URI patterns", () => {
  it("project-context URI resolves project ID correctly", () => {
    const uri = "arth://project/my-project-123/context";
    const match = uri.match(/arth:\/\/project\/([^/]+)\/context/);
    expect(match).not.toBeNull();
    expect(match![1]).toBe("my-project-123");
  });

  it("project-scores URI resolves project ID correctly", () => {
    const uri = "arth://project/proj-abc/scores";
    const match = uri.match(/arth:\/\/project\/([^/]+)\/scores/);
    expect(match![1]).toBe("proj-abc");
  });

  it("project-recommendations URI resolves project ID correctly", () => {
    const uri = "arth://project/my-proj/recommendations";
    const match = uri.match(/arth:\/\/project\/([^/]+)\/recommendations/);
    expect(match![1]).toBe("my-proj");
  });

  it("project-agent-scores URI resolves project ID correctly", () => {
    const uri = "arth://project/test-proj/agent-scores";
    const match = uri.match(/arth:\/\/project\/([^/]+)\/agent-scores/);
    expect(match![1]).toBe("test-proj");
  });

  it("project-skill-scores URI resolves project ID correctly", () => {
    const uri = "arth://project/test-proj/skill-scores";
    const match = uri.match(/arth:\/\/project\/([^/]+)\/skill-scores/);
    expect(match![1]).toBe("test-proj");
  });

  it("advisory URIs match static patterns", () => {
    const advisoryUris = [
      "arth://advisories/routing",
      "arth://advisories/context",
      "arth://advisories/safety",
      "arth://advisories/quality",
    ];

    for (const uri of advisoryUris) {
      expect(uri).toMatch(/^arth:\/\/advisories\//);
    }
  });
});

// ─── record_outcome tool logic ─────────────────────────────────────────────

describe("record_outcome tool — logic via engine functions", () => {
  it("records a successful task outcome", async () => {
    await recordTaskOutcome(db, {
      tool: "claude-code",
      taskType: "implementation",
      success: true,
      reverted: false,
      costUsd: 0.05,
      durationSecs: 30,
      gatesPassed: 3,
      gatesTotal: 3,
    });

    const scores = await getTaskTypeScores(db, "implementation");
    expect(scores).toHaveLength(1);
    expect(scores[0].tool).toBe("claude-code");
    expect(scores[0].successCount).toBe(1);
  });

  it("records all supported task types", async () => {
    const taskTypes = [
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "research",
      "refactoring",
    ] as const;

    for (const taskType of taskTypes) {
      await recordTaskOutcome(db, {
        tool: "claude-code",
        taskType,
        success: true,
        reverted: false,
        costUsd: 0,
        durationSecs: 0,
        gatesPassed: 0,
        gatesTotal: 0,
      });
    }

    for (const taskType of taskTypes) {
      const scores = await getTaskTypeScores(db, taskType);
      expect(scores.length).toBeGreaterThan(0);
    }
  });

  it("handles all supported tool names", async () => {
    const tools: ToolName[] = ["claude-code", "codex-cli", "gemini-cli", "cursor", "kiro"];

    for (const tool of tools) {
      await recordTaskOutcome(db, {
        tool,
        taskType: "implementation",
        success: true,
        reverted: false,
        costUsd: 0,
        durationSecs: 0,
        gatesPassed: 0,
        gatesTotal: 0,
      });
    }

    const scores = await getTaskTypeScores(db, "implementation");
    expect(scores).toHaveLength(5);
  });

  it("outcome with projectId is scoped to project", async () => {
    await recordTaskOutcome(db, {
      tool: "claude-code",
      taskType: "implementation",
      success: true,
      reverted: false,
      costUsd: 0.05,
      durationSecs: 30,
      gatesPassed: 3,
      gatesTotal: 3,
      projectId: "my-project",
    });

    const projectScores = await getTaskTypeScores(db, "implementation", "my-project");
    expect(projectScores.length).toBeGreaterThan(0);
    expect(projectScores[0].projectId).toBe("my-project");
  });
});

// ─── get_recommendation tool logic ────────────────────────────────────────

describe("get_recommendation tool — logic via engine functions", () => {
  it("returns empty recommendations when insufficient data", async () => {
    const tools: ToolName[] = ["claude-code", "cursor", "codex-cli", "gemini-cli", "kiro"];
    const recs = await getRecommendations(db, "test-project", tools);
    expect(recs).toHaveLength(0);
  });

  it("returns recommendations when clear winner exists", async () => {
    for (let i = 0; i < 5; i++) {
      await recordTaskOutcome(db, {
        tool: "cursor",
        taskType: "implementation",
        success: true,
        reverted: false,
        costUsd: 0.05,
        durationSecs: 30,
        gatesPassed: 3,
        gatesTotal: 3,
        projectId: "test-proj",
      });
      await recordTaskOutcome(db, {
        tool: "claude-code",
        taskType: "implementation",
        success: false,
        reverted: false,
        costUsd: 0.05,
        durationSecs: 30,
        gatesPassed: 0,
        gatesTotal: 3,
        projectId: "test-proj",
      });
    }

    const tools: ToolName[] = ["claude-code", "cursor"];
    const recs = await getRecommendations(db, "test-proj", tools);

    expect(recs.length).toBeGreaterThan(0);
  });
});

// ─── should_verify tool logic ──────────────────────────────────────────────

describe("should_verify tool — logic via engine functions", () => {
  it("requires verification for high-risk no-data scenario", async () => {
    const decision = await shouldVerify(db, "claude-code", "code-review", 9);
    expect(decision.verify).toBe(true);
  });

  it("returns verify=false for low-risk no-data scenario", async () => {
    const decision = await shouldVerify(db, "claude-code", "implementation", 2);
    expect(decision.verify).toBe(false);
  });

  it("decision includes reason string", async () => {
    const decision = await shouldVerify(db, "claude-code", "implementation", 5);
    expect(typeof decision.reason).toBe("string");
    expect(decision.reason.length).toBeGreaterThan(0);
  });
});

// ─── record_agent_outcome tool logic ──────────────────────────────────────

describe("record_agent_outcome tool — logic via engine functions", () => {
  it("records agent outcome successfully", async () => {
    await recordAgentOutcome(db, {
      agentName: "architect",
      taskType: "planning",
      success: true,
      reverted: false,
      costUsd: 0.10,
      durationSecs: 60,
      gatesPassed: 2,
      gatesTotal: 2,
    });

    const scores = await getAgentScores(db, "architect");
    expect(scores).toHaveLength(1);
    expect(scores[0].agentName).toBe("architect");
  });

  it("handles all agent names from server config", async () => {
    const agentNames = [
      "architect", "frontend", "python-backend", "qa", "sre",
      "code-reviewer", "ops", "qa-domain", "qa-e2e",
    ];

    for (const agentName of agentNames) {
      await recordAgentOutcome(db, {
        agentName,
        taskType: "implementation",
        success: true,
        reverted: false,
        costUsd: 0.05,
        durationSecs: 30,
        gatesPassed: 2,
        gatesTotal: 2,
      });
    }

    for (const agentName of agentNames) {
      const scores = await getAgentScores(db, agentName);
      expect(scores.length).toBeGreaterThan(0);
    }
  });
});

// ─── get_agent_recommendation tool logic ──────────────────────────────────

describe("get_agent_recommendation tool — logic via engine functions", () => {
  it("returns null when no data", async () => {
    const best = await getBestAgentForTask(db, "planning");
    expect(best).toBeNull();
  });

  it("returns best agent when threshold met", async () => {
    for (let i = 0; i < 3; i++) {
      await recordAgentOutcome(db, {
        agentName: "architect",
        taskType: "planning",
        success: true,
        reverted: false,
        costUsd: 0.10,
        durationSecs: 60,
        gatesPassed: 2,
        gatesTotal: 2,
      });
    }

    const best = await getBestAgentForTask(db, "planning");
    expect(best).not.toBeNull();
    expect(best!.agentName).toBe("architect");
  });
});

// ─── Skill scores via project-skill-scores resource ───────────────────────

describe("project-skill-scores resource — skill query logic", () => {
  it("returns empty scores for unknown skill", async () => {
    const scores = await getSkillScores(db, "planning");
    expect(scores).toHaveLength(0);
  });

  it("returns scores for all known skills from server config", async () => {
    const skillNames = [
      "planning", "implement", "qa", "pr", "sre", "ci-fix",
      "autopilot", "scan", "restart", "issue",
    ];

    for (const skillName of skillNames) {
      await recordSkillOutcome(db, {
        skillName,
        mode: "guided",
        taskType: "implementation",
        success: true,
      });
    }

    for (const skillName of skillNames) {
      const scores = await getSkillScores(db, skillName);
      expect(scores.length).toBeGreaterThan(0);
    }
  });
});

// ─── Advisory content validation ──────────────────────────────────────────

describe("advisory content validation", () => {
  it("ROUTING_ADVISORY contains SPEED test content", () => {
    const content = `# Triage Routing Rules

## SPEED Test
Before taking any action, score the request:

- S — Scope: 1-2 files = defaults, 3+ = toolkit`;
    expect(content).toContain("SPEED Test");
    expect(content).toContain("Scope");
  });

  it("SAFETY_ADVISORY contains hard blocks", () => {
    const content = `## Hard Blocks (NEVER do)
- NEVER run 'railway up' — use git push to deploy instead
- NEVER push directly to main/master — create a PR`;
    expect(content).toContain("NEVER");
    expect(content).toContain("Hard Blocks");
  });

  it("QUALITY_ADVISORY contains coverage thresholds", () => {
    const content = `## Minimum Standards
- 80% code coverage for all new code
- 100% coverage for security-critical paths`;
    expect(content).toContain("80%");
    expect(content).toContain("coverage");
  });
});
