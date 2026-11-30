import { confirm, checkbox, select } from "@inquirer/prompts";
import { detectTools } from "./detect.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SetupResult {
  tools: string[];
  bundle: string;
  skills: string[];
  agents: string[];
  hooks: string[];
  mode: "guided" | "autopilot";
}

// ---------------------------------------------------------------------------
// Skill bundle definitions — mirrors @arth/shared SKILL_BUNDLES
// (kept local to avoid adding a dependency on @arth/shared in create-arth)
// ---------------------------------------------------------------------------

interface BundleDefinition {
  skills: string[];
  agents: string[];
  hooks: string[];
}

const SKILL_BUNDLES: Record<string, BundleDefinition> = {
  "Full Stack": {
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
  "Frontend Focus": {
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
  "Backend Focus": {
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
  "QA & Security": {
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
  Minimal: {
    skills: ["scan", "qa", "pr", "issue"],
    agents: ["qa", "code-reviewer"],
    hooks: [
      "triage-router.sh",
      "session-bootstrap.sh",
      "post-git-state.sh",
    ],
  },
};

// All individual skills available for custom selection
const ALL_SKILLS = [
  "planning",
  "implement",
  "qa",
  "qa-incident",
  "qa-learn",
  "pr",
  "sre",
  "ci-fix",
  "autopilot",
  "scan",
  "restart",
  "issue",
  "explore",
  "superpowers",
  "sync",
  "onboard",
  "discord-ops",
];

const ALL_AGENTS = [
  "architect",
  "frontend",
  "python-backend",
  "qa",
  "qa-domain",
  "qa-e2e",
  "qa-challenger",
  "qa-baseline-updater",
  "qa-test-promoter",
  "sre",
  "code-reviewer",
  "ops",
  "design-studio-create",
  "design-studio-critique",
  "design-studio-think",
  "explore-light",
  "gtm-expert",
  "product-manager",
];

const ALL_HOOKS = [
  "triage-router.sh",
  "session-bootstrap.sh",
  "pre-bash-guard.sh",
  "pre-task-context.sh",
  "pre-edit-guard.sh",
  "post-test-summary.sh",
  "post-edit-lint.sh",
  "post-deploy-health.sh",
  "post-git-state.sh",
  "sync-worktree.sh",
  "sync-agents.sh",
  "sync-railway-worktree.sh",
];

// ---------------------------------------------------------------------------
// Prompt functions
// ---------------------------------------------------------------------------

async function selectTools(): Promise<string[]> {
  const detected = detectTools();

  const choices = detected.map((tool) => ({
    name: tool.installed
      ? `${tool.name} ${tool.version ? `(${tool.version})` : "(detected)"}`
      : `${tool.name} (not found)`,
    value: tool.name,
    checked: tool.installed,
  }));

  return checkbox({
    message: "Which AI tools do you use?",
    choices,
    required: true,
  });
}

async function selectBundle(): Promise<{
  bundle: string;
  skills: string[];
  agents: string[];
  hooks: string[];
}> {
  const bundleNames = Object.keys(SKILL_BUNDLES);

  const bundle = await select({
    message: "Choose a skill bundle:",
    choices: [
      ...bundleNames.map((name) => ({
        name,
        value: name,
        description: `${SKILL_BUNDLES[name].skills.length} skills, ${SKILL_BUNDLES[name].agents.length} agents`,
      })),
      {
        name: "Custom",
        value: "Custom",
        description: "Pick individual skills, agents, and hooks",
      },
    ],
  });

  if (bundle === "Custom") {
    const skills = await checkbox({
      message: "Select skills to install:",
      choices: ALL_SKILLS.map((s) => ({ name: s, value: s, checked: true })),
    });

    const agents = await checkbox({
      message: "Select agents to enable:",
      choices: ALL_AGENTS.map((a) => ({ name: a, value: a, checked: true })),
    });

    const hooks = await checkbox({
      message: "Select git hooks to configure:",
      choices: ALL_HOOKS.map((h) => ({ name: h, value: h, checked: true })),
    });

    return { bundle: "Custom", skills, agents, hooks };
  }

  const def = SKILL_BUNDLES[bundle];
  return {
    bundle,
    skills: def.skills,
    agents: def.agents,
    hooks: def.hooks,
  };
}

async function selectMode(): Promise<"guided" | "autopilot"> {
  return select({
    message: "Operation mode:",
    choices: [
      {
        name: "Guided",
        value: "guided" as const,
        description:
          "Arth suggests actions and waits for approval before executing",
      },
      {
        name: "Autopilot",
        value: "autopilot" as const,
        description:
          "Arth executes automatically, pausing only for high-risk operations",
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Quick-start defaults
// ---------------------------------------------------------------------------

const QUICK_START_DEFAULTS: SetupResult = {
  tools: ["Claude Code"],
  bundle: "Full Stack",
  skills: SKILL_BUNDLES["Full Stack"].skills,
  agents: SKILL_BUNDLES["Full Stack"].agents,
  hooks: SKILL_BUNDLES["Full Stack"].hooks,
  mode: "guided",
};

// ---------------------------------------------------------------------------
// Main orchestrator
// ---------------------------------------------------------------------------

export async function runPrompts(quick: boolean): Promise<SetupResult> {
  if (quick) {
    const ok = await confirm({
      message:
        "This will set up Arth with defaults (Claude Code, Full Stack bundle, Guided mode). Continue?",
      default: true,
    });

    if (!ok) {
      console.log("\nSetup cancelled.\n");
      process.exit(0);
    }

    // Even in quick mode, detect installed tools so config is accurate
    const detected = detectTools();
    const installedTools = detected
      .filter((t) => t.installed)
      .map((t) => t.name);

    return {
      ...QUICK_START_DEFAULTS,
      tools:
        installedTools.length > 0
          ? installedTools
          : QUICK_START_DEFAULTS.tools,
    };
  }

  // Custom setup — full interactive prompts
  const tools = await selectTools();
  const { bundle, skills, agents, hooks } = await selectBundle();
  const mode = await selectMode();

  return { tools, bundle, skills, agents, hooks, mode };
}
