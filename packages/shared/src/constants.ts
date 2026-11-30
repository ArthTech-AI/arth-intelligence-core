import type { ModelTier, SkillBundle, WorkflowPhase } from "./types.js";

// ─── Model Costs (USD per 1M tokens) ────────────────────────────────────────

export const MODEL_COSTS: Record<
  ModelTier,
  { input: number; output: number; cacheWrite?: number; cacheRead?: number }
> = {
  opus: { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  sonnet: { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  haiku: { input: 0.25, output: 1.25, cacheWrite: 0.3, cacheRead: 0.025 },
  "codex-1": { input: 2.0, output: 8.0 },
  "gemini-pro": { input: 1.25, output: 5.0 },
  "gemini-flash": { input: 0.075, output: 0.3 },
  "cursor-composer": { input: 3.0, output: 15.0 }, // estimated
  custom: { input: 5.0, output: 25.0 }, // conservative default
};

// ─── Workflow Phases ─────────────────────────────────────────────────────────

export const WORKFLOW_PHASES: WorkflowPhase[] = [
  "assess",
  "classify",
  "plan",
  "implement",
  "test",
  "review",
  "ship",
  "learn",
];

export const PHASE_LABELS: Record<WorkflowPhase, string> = {
  assess: "Assess",
  classify: "Classify",
  plan: "Plan",
  implement: "Implement",
  test: "Test",
  review: "Review",
  ship: "Ship",
  learn: "Learn",
};

export const PHASE_DESCRIPTIONS: Record<WorkflowPhase, string> = {
  assess: "What's the most important thing to work on right now?",
  classify: "How risky is this? Do I need help?",
  plan: "How should I approach this?",
  implement: "Who's best for this specific work?",
  test: "What could go wrong? What broke before?",
  review: "Does this actually solve the problem? Is it safe?",
  ship: "Is this ready? What do I tell the team?",
  learn: "What went well? What should I do differently?",
};

// ─── Skill Bundles ───────────────────────────────────────────────────────────
// Maps to toolkit items from portable.manifest — READ ONLY, never modifies

export const SKILL_BUNDLES: SkillBundle[] = [
  {
    name: "Full Stack",
    description: "Planning, dev, QA, deploy, autopilot — the works",
    skills: [
      "planning",
      "implement",
      "qa",
      "pr",
      "sre",
      "ci-fix",
      "autopilot",
      "scan",
      "restart",
      "issue",
    ],
    agents: [
      "architect",
      "frontend",
      "python-backend",
      "qa",
      "sre",
      "code-reviewer",
      "ops",
    ],
    hooks: [
      "triage-router.sh",
      "session-bootstrap.sh",
      "pre-bash-guard.sh",
      "pre-task-context.sh",
      "pre-edit-guard.sh",
      "post-test-summary.sh",
      "post-edit-lint.sh",
      "post-git-state.sh",
    ],
  },
  {
    name: "Frontend Focus",
    description: "Planning, frontend development, QA",
    skills: ["planning", "implement", "qa", "pr", "scan", "issue"],
    agents: [
      "architect",
      "frontend",
      "qa",
      "code-reviewer",
      "design-studio-create",
      "design-studio-critique",
    ],
    hooks: [
      "triage-router.sh",
      "session-bootstrap.sh",
      "pre-edit-guard.sh",
      "post-edit-lint.sh",
      "post-git-state.sh",
    ],
  },
  {
    name: "Backend Focus",
    description: "Planning, backend development, QA, SRE",
    skills: [
      "planning",
      "implement",
      "qa",
      "pr",
      "sre",
      "ci-fix",
      "scan",
      "restart",
      "issue",
    ],
    agents: [
      "architect",
      "python-backend",
      "qa",
      "sre",
      "code-reviewer",
      "ops",
    ],
    hooks: [
      "triage-router.sh",
      "session-bootstrap.sh",
      "pre-bash-guard.sh",
      "pre-task-context.sh",
      "post-test-summary.sh",
      "post-git-state.sh",
    ],
  },
  {
    name: "QA & Security",
    description: "QA suite, security scanning, incident response",
    skills: ["qa", "qa-incident", "qa-learn", "ci-fix", "scan", "issue"],
    agents: [
      "qa",
      "qa-domain",
      "qa-e2e",
      "qa-challenger",
      "qa-baseline-updater",
      "qa-test-promoter",
      "code-reviewer",
    ],
    hooks: [
      "triage-router.sh",
      "post-test-summary.sh",
      "pre-bash-guard.sh",
      "post-git-state.sh",
    ],
  },
  {
    name: "Minimal",
    description: "Just the essentials — scan, QA, PR",
    skills: ["scan", "qa", "pr", "issue"],
    agents: ["qa", "code-reviewer"],
    hooks: [
      "triage-router.sh",
      "session-bootstrap.sh",
      "post-git-state.sh",
    ],
  },
];

// ─── Default Paths ───────────────────────────────────────────────────────────

export const ARTH_GLOBAL_DIR = ".arth";
export const ARTH_CONFIG_FILE = ".arth.json";
export const CLAUDE_AGENTS_DEFAULT_PATH = ".claude-agents";
export const CLAUDE_PROJECT_DIR = ".claude";

// ─── Default Ports ───────────────────────────────────────────────────────────

export const DEFAULT_API_PORT = 3100;
export const DEFAULT_DASHBOARD_PORT = 3000;
export const DEFAULT_WS_PORT = 3101;
