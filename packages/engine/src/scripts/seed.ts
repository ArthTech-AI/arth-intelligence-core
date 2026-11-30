#!/usr/bin/env tsx
/**
 * Seed script — populates the Arth DB with realistic demo data.
 *
 * Usage:
 *   pnpm --filter @arth/engine seed           # seed data
 *   pnpm --filter @arth/engine seed -- --clean # wipe tables then seed
 *   pnpm db:seed                               # from repo root
 *   pnpm db:seed -- --clean                    # from repo root with clean
 */

import { createDb, closeDb } from "../state/db.js";
import { createProject } from "../state/store.js";
import {
  projects,
  sessions,
  agents,
  events,
  patterns,
  toolScores,
  agentScores,
  skillScores,
} from "../state/schema.js";
import { recordTaskOutcome } from "../intelligence/scorer.js";
import { recordAgentOutcome } from "../intelligence/agent-scorer.js";
import { recordPattern } from "../state/store.js";
import type { TaskType } from "../intelligence/scorer.js";
import type { ToolName, PatternType } from "@arth/shared";

// ─── Config ──────────────────────────────────────────────────────────────────

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

const CLEAN = process.argv.includes("--clean");

const TOOLS: ToolName[] = [
  "claude-code",
  "cursor",
  "codex-cli",
];

const TASK_TYPES: TaskType[] = [
  "planning",
  "implementation",
  "testing",
  "code-review",
  "pr-creation",
  "research",
  "refactoring",
];

const AGENTS = [
  { name: "architect", role: "System design & planning", model: "opus" },
  { name: "frontend", role: "UI engineering", model: "sonnet" },
  { name: "backend", role: "API & services engineering", model: "sonnet" },
  { name: "qa", role: "Testing & quality assurance", model: "haiku" },
  { name: "devops", role: "Infrastructure & deployment", model: "sonnet" },
];

// Real projects (your actual repos)
const REAL_PROJECTS = [
  { name: "arth", path: "~/arth" },
  { name: "acme-app", path: "~/acme-app" },
  { name: "claude-agents", path: "~/.claude-agents" },
];

// Demo projects (seed data for showcasing dashboard)
const DEMO_PROJECTS = [
  { name: "demo-saas-app", path: "~/projects/demo-saas-app" },
  { name: "demo-mobile-api", path: "~/projects/demo-mobile-api" },
  { name: "demo-data-pipeline", path: "~/projects/demo-data-pipeline" },
];

const PROJECTS = [...REAL_PROJECTS, ...DEMO_PROJECTS];

// ─── Tool Distribution Profiles ──────────────────────────────────────────────

interface ToolProfile {
  successRange: [number, number]; // min/max success rate
  costRange: [number, number]; // USD per task
  durationRange: [number, number]; // seconds
  revertRate: number; // probability of revert (0-1)
  gatePassRate: number; // probability gates pass
}

const TOOL_PROFILES: Record<ToolName, ToolProfile> = {
  "claude-code": {
    successRange: [0.85, 0.95],
    costRange: [0.05, 0.15],
    durationRange: [300, 600],
    revertRate: 0.03,
    gatePassRate: 0.9,
  },
  cursor: {
    successRange: [0.75, 0.85],
    costRange: [0.02, 0.05],
    durationRange: [60, 180],
    revertRate: 0.08,
    gatePassRate: 0.8,
  },
  "codex-cli": {
    successRange: [0.7, 0.8],
    costRange: [0.01, 0.03],
    durationRange: [30, 120],
    revertRate: 0.1,
    gatePassRate: 0.72,
  },
  "gemini-cli": {
    successRange: [0.72, 0.82],
    costRange: [0.01, 0.04],
    durationRange: [40, 150],
    revertRate: 0.09,
    gatePassRate: 0.74,
  },
  kiro: {
    successRange: [0.74, 0.84],
    costRange: [0.02, 0.06],
    durationRange: [50, 160],
    revertRate: 0.07,
    gatePassRate: 0.76,
  },
};

// ─── Agent Profiles ──────────────────────────────────────────────────────────

interface AgentProfile {
  taskTypes: TaskType[];
  successRate: number;
  costRange: [number, number];
  durationRange: [number, number];
  revertRate: number;
}

const AGENT_PROFILES: Record<string, AgentProfile> = {
  architect: {
    taskTypes: ["planning", "research", "code-review"],
    successRate: 0.92,
    costRange: [0.08, 0.2],
    durationRange: [180, 400],
    revertRate: 0.02,
  },
  frontend: {
    taskTypes: ["implementation", "refactoring", "testing"],
    successRate: 0.84,
    costRange: [0.04, 0.1],
    durationRange: [120, 300],
    revertRate: 0.06,
  },
  backend: {
    taskTypes: ["implementation", "refactoring", "testing"],
    successRate: 0.86,
    costRange: [0.05, 0.12],
    durationRange: [150, 350],
    revertRate: 0.05,
  },
  qa: {
    taskTypes: ["testing", "code-review"],
    successRate: 0.88,
    costRange: [0.02, 0.06],
    durationRange: [60, 180],
    revertRate: 0.02,
  },
  devops: {
    taskTypes: ["implementation", "planning"],
    successRate: 0.8,
    costRange: [0.03, 0.08],
    durationRange: [90, 250],
    revertRate: 0.07,
  },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function randInt(min: number, max: number): number {
  return Math.floor(rand(min, max + 1));
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function coinFlip(probability: number): boolean {
  return Math.random() < probability;
}

// ─── Clean ───────────────────────────────────────────────────────────────────

async function cleanTables(db: ReturnType<typeof createDb>["db"]) {
  console.log("  Cleaning all tables...");
  // Delete in reverse dependency order
  await db.delete(skillScores);
  await db.delete(agentScores);
  await db.delete(toolScores);
  await db.delete(patterns);
  await db.delete(events);
  await db.delete(agents);
  await db.delete(sessions);
  await db.delete(projects);
  console.log("  All tables cleaned.");
}

// ─── Seed Projects ───────────────────────────────────────────────────────────

async function seedProjects(db: ReturnType<typeof createDb>["db"]) {
  const projectIds: string[] = [];

  for (const proj of PROJECTS) {
    const id = await createProject(db, {
      name: proj.name,
      path: proj.path,
      config: {
        version: 1,
        tools: ["claude-code", "cursor", "codex-cli"] as ToolName[],
        skills: ["planning", "implement", "qa", "pr"],
        agents: AGENTS.map((a) => a.name),
        hooks: ["triage-router.sh", "session-bootstrap.sh"],
        mode: "guided",
        gates: { lint: "enforce", test: "enforce", security: "warn" },
      },
    });
    projectIds.push(id);
    console.log(`  Project: ${proj.name} (${id})`);
  }

  return projectIds;
}

// ─── Seed Task Outcomes ──────────────────────────────────────────────────────

async function seedTaskOutcomes(
  db: ReturnType<typeof createDb>["db"],
  projectIds: string[],
) {
  let count = 0;

  for (const tool of TOOLS) {
    const profile = TOOL_PROFILES[tool];

    for (const taskType of TASK_TYPES) {
      // 1-3 outcomes per tool+taskType combo
      const numOutcomes = randInt(1, 3);

      for (let i = 0; i < numOutcomes; i++) {
        const projectId = pick(projectIds);
        const successProb = rand(profile.successRange[0], profile.successRange[1]);
        const success = coinFlip(successProb);
        const reverted = !success ? coinFlip(0.3) : coinFlip(profile.revertRate);

        await recordTaskOutcome(db, {
          tool,
          taskType,
          projectId,
          success,
          reverted,
          costUsd: Number(rand(profile.costRange[0], profile.costRange[1]).toFixed(4)),
          durationSecs: Number(rand(profile.durationRange[0], profile.durationRange[1]).toFixed(1)),
          gatesPassed: success ? (coinFlip(profile.gatePassRate) ? 3 : 2) : randInt(0, 2),
          gatesTotal: 3,
        });

        count++;
      }
    }
  }

  // Extra outcomes for primary projects to ensure 50+ total
  const extraTools: ToolName[] = ["claude-code", "cursor", "codex-cli"];
  const extraTypes: TaskType[] = ["implementation", "testing", "code-review"];

  for (let i = 0; i < 20; i++) {
    const tool = pick(extraTools);
    const taskType = pick(extraTypes);
    const profile = TOOL_PROFILES[tool];
    const projectId = pick(projectIds);
    const successProb = rand(profile.successRange[0], profile.successRange[1]);
    const success = coinFlip(successProb);

    await recordTaskOutcome(db, {
      tool,
      taskType,
      projectId,
      success,
      reverted: !success ? coinFlip(0.3) : coinFlip(profile.revertRate),
      costUsd: Number(rand(profile.costRange[0], profile.costRange[1]).toFixed(4)),
      durationSecs: Number(rand(profile.durationRange[0], profile.durationRange[1]).toFixed(1)),
      gatesPassed: success ? (coinFlip(profile.gatePassRate) ? 3 : 2) : randInt(0, 2),
      gatesTotal: 3,
    });

    count++;
  }

  console.log(`  Task outcomes: ${count}`);
}

// ─── Seed Agent Outcomes ─────────────────────────────────────────────────────

async function seedAgentOutcomes(
  db: ReturnType<typeof createDb>["db"],
  projectIds: string[],
) {
  let count = 0;

  for (const agent of AGENTS) {
    const profile = AGENT_PROFILES[agent.name];

    for (const taskType of profile.taskTypes) {
      const numOutcomes = randInt(2, 5);

      for (let i = 0; i < numOutcomes; i++) {
        const projectId = pick(projectIds);
        const success = coinFlip(profile.successRate);

        await recordAgentOutcome(db, {
          agentName: agent.name,
          taskType,
          projectId,
          success,
          reverted: !success ? coinFlip(0.3) : coinFlip(profile.revertRate),
          costUsd: Number(rand(profile.costRange[0], profile.costRange[1]).toFixed(4)),
          durationSecs: Number(rand(profile.durationRange[0], profile.durationRange[1]).toFixed(1)),
          gatesPassed: success ? 3 : randInt(0, 2),
          gatesTotal: 3,
        });

        count++;
      }
    }
  }

  console.log(`  Agent outcomes: ${count}`);
}

// ─── Seed Patterns ───────────────────────────────────────────────────────────

async function seedPatterns(
  db: ReturnType<typeof createDb>["db"],
  projectIds: string[],
) {
  const patternData: Array<{
    type: PatternType;
    trigger: string;
    outcome: string;
    confidence: number;
    projectId?: string;
  }> = [
    // Tool preference patterns
    {
      type: "tool_preference",
      trigger: "code-review",
      outcome: "claude-code consistently outperforms cursor for code-review (91% vs 68%)",
      confidence: 0.92,
      projectId: projectIds[0],
    },
    {
      type: "tool_preference",
      trigger: "implementation",
      outcome: "claude-code delivers highest quality for implementation tasks but at 3x cost of codex-cli",
      confidence: 0.88,
    },
    {
      type: "tool_preference",
      trigger: "testing",
      outcome: "codex-cli is the most cost-effective choice for testing with sandboxed execution",
      confidence: 0.84,
      projectId: projectIds[1],
    },
    {
      type: "tool_preference",
      trigger: "pr-creation",
      outcome: "claude-code and cursor both excel at PR creation with similar quality",
      confidence: 0.79,
    },
    {
      type: "tool_preference",
      trigger: "planning",
      outcome: "claude-code recommended for planning tasks due to large context window",
      confidence: 0.9,
      projectId: projectIds[2],
    },

    // Cost insight patterns
    {
      type: "cost_insight",
      trigger: "implementation",
      outcome: "codex-cli costs 75% less than claude-code for implementation with 10% quality tradeoff",
      confidence: 0.87,
    },
    {
      type: "cost_insight",
      trigger: "testing",
      outcome: "codex-cli sandboxed execution costs 60% less than claude-code for test generation",
      confidence: 0.81,
      projectId: projectIds[0],
    },
    {
      type: "cost_insight",
      trigger: "refactoring",
      outcome: "cursor provides best cost/quality ratio for refactoring tasks in IDE-integrated workflows",
      confidence: 0.76,
    },
    {
      type: "cost_insight",
      trigger: "research",
      outcome: "codex-cli is the cheapest option for research tasks with fast execution",
      confidence: 0.82,
    },

    // Risk patterns
    {
      type: "risk_pattern",
      trigger: "refactoring:cursor",
      outcome: "cursor has 20% revert rate for refactoring tasks — recommend second review",
      confidence: 0.85,
      projectId: projectIds[0],
    },
    {
      type: "risk_pattern",
      trigger: "implementation:codex-cli",
      outcome: "codex-cli has higher failure rate on complex multi-file implementations",
      confidence: 0.78,
    },
    {
      type: "risk_pattern",
      trigger: "testing:cursor",
      outcome: "cursor test generation sometimes misses edge cases — pair with codex-cli for verification",
      confidence: 0.72,
    },

    // Quality outcome patterns
    {
      type: "quality_outcome",
      trigger: "code-review:claude-code",
      outcome: "claude-code code reviews catch 35% more issues than automated linting alone",
      confidence: 0.91,
    },
    {
      type: "quality_outcome",
      trigger: "testing:codex-cli",
      outcome: "codex-cli sandboxed execution prevents 95% of accidental production side effects",
      confidence: 0.89,
      projectId: projectIds[1],
    },

    // Decision outcome patterns
    {
      type: "decision_outcome",
      trigger: "multi-tool:implementation",
      outcome: "Using claude-code for planning then codex-cli for implementation reduced costs 40% with same quality",
      confidence: 0.83,
    },
    {
      type: "decision_outcome",
      trigger: "verification:code-review",
      outcome: "Dual-tool verification on code-review caught 12% additional issues vs single tool",
      confidence: 0.86,
      projectId: projectIds[2],
    },
  ];

  for (const p of patternData) {
    await recordPattern(db, {
      projectId: p.projectId,
      type: p.type,
      trigger: p.trigger,
      outcome: p.outcome,
      confidence: p.confidence,
    });
  }

  console.log(`  Patterns: ${patternData.length}`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log("\n  Arth Seed Script");
  console.log("  ════════════════\n");

  const { db, client } = createDb(DATABASE_URL);

  try {
    if (CLEAN) {
      await cleanTables(db);
      console.log();
    }

    console.log("  Seeding projects...");
    const projectIds = await seedProjects(db);
    console.log();

    console.log("  Seeding task outcomes...");
    await seedTaskOutcomes(db, projectIds);
    console.log();

    console.log("  Seeding agent outcomes...");
    await seedAgentOutcomes(db, projectIds);
    console.log();

    console.log("  Seeding patterns...");
    await seedPatterns(db, projectIds);
    console.log();

    console.log("  Seed complete!\n");
  } catch (err) {
    console.error("\n  Seed failed:", err);
    process.exit(1);
  } finally {
    await closeDb(client);
  }
}

main();
