import type { EngineDb } from "../state/db.js";
import type { ToolName } from "@arth/shared";
import type { TaskType } from "../intelligence/scorer.js";
import { getOptimalRouting } from "../intelligence/recommender.js";
import { getTaskTypeScores } from "../intelligence/scorer.js";

// ─── Public Interfaces ───────────────────────────────────────────────────────

export interface TaskPlan {
  steps: TaskStep[];
  estimatedCost: { min: number; max: number };
  estimatedDuration: { min: number; max: number };
}

export interface TaskStep {
  order: number;
  taskType: TaskType;
  description: string;
  tool: ToolName;
  confidence: number;
  reason: string;
  dependsOn: number[];
}

// ─── Keyword Classification ──────────────────────────────────────────────────

const TASK_TYPE_KEYWORDS: Record<TaskType, string[]> = {
  planning: ["plan", "design", "architect"],
  implementation: ["implement", "build", "create", "add", "scaffold"],
  testing: ["test", "spec", "coverage"],
  "code-review": ["review", "audit", "check"],
  refactoring: ["refactor", "rename", "restructure", "clean"],
  research: ["research", "investigate", "explore", "find"],
  "pr-creation": ["pr", "pull request", "merge"],
};

/** Default cost/duration estimates when no historical data exists */
const DEFAULT_ESTIMATES: Record<TaskType, { cost: { min: number; max: number }; duration: { min: number; max: number } }> = {
  planning:       { cost: { min: 0.05, max: 0.10 }, duration: { min: 30, max: 120 } },
  implementation: { cost: { min: 0.08, max: 0.20 }, duration: { min: 60, max: 300 } },
  testing:        { cost: { min: 0.02, max: 0.08 }, duration: { min: 30, max: 120 } },
  "code-review":  { cost: { min: 0.05, max: 0.15 }, duration: { min: 60, max: 180 } },
  refactoring:    { cost: { min: 0.05, max: 0.15 }, duration: { min: 60, max: 240 } },
  research:       { cost: { min: 0.03, max: 0.10 }, duration: { min: 30, max: 120 } },
  "pr-creation":  { cost: { min: 0.02, max: 0.05 }, duration: { min: 15, max: 60 } },
};

// ─── Internal Helpers ────────────────────────────────────────────────────────

/** Detect which task types a description maps to via keyword matching */
function classifyDescription(description: string): TaskType[] {
  const lower = description.toLowerCase();
  const matched: TaskType[] = [];

  for (const [taskType, keywords] of Object.entries(TASK_TYPE_KEYWORDS) as [TaskType, string[]][]) {
    if (keywords.some((kw) => lower.includes(kw))) {
      matched.push(taskType);
    }
  }

  return matched;
}

/** Determine the multi-step decomposition based on detected task types */
function buildStepSequence(description: string, detected: TaskType[]): { taskType: TaskType; description: string }[] {
  const lower = description.toLowerCase();

  // Bug fix pattern
  if (lower.includes("fix") || lower.includes("bug") || lower.includes("error")) {
    return [
      { taskType: "research", description: "Investigate root cause" },
      { taskType: "implementation", description: "Implement fix" },
      { taskType: "testing", description: "Verify fix with tests" },
    ];
  }

  // Refactoring pattern
  if (detected.includes("refactoring")) {
    return [
      { taskType: "planning", description: "Plan refactoring approach" },
      { taskType: "refactoring", description: "Execute refactoring" },
      { taskType: "testing", description: "Verify refactoring with tests" },
      { taskType: "code-review", description: "Review refactored code" },
    ];
  }

  // Feature implementation (composite — contains implementation keywords + more)
  const hasImplementation = detected.includes("implementation");
  const isComposite = detected.length > 1 || (hasImplementation && (
    lower.includes("feature") || lower.includes("module") || lower.includes("component") || lower.includes("service")
  ));

  if (hasImplementation && isComposite) {
    return [
      { taskType: "planning", description: "Plan implementation approach" },
      { taskType: "implementation", description: "Implement changes" },
      { taskType: "testing", description: "Write and run tests" },
      { taskType: "code-review", description: "Review implementation" },
    ];
  }

  // Also treat bare "implement/build/create/add" with no other specific type as a feature flow
  if (hasImplementation && detected.length === 1) {
    return [
      { taskType: "planning", description: "Plan implementation approach" },
      { taskType: "implementation", description: "Implement changes" },
      { taskType: "testing", description: "Write and run tests" },
      { taskType: "code-review", description: "Review implementation" },
    ];
  }

  // Single task type — direct dispatch
  if (detected.length === 1) {
    return [{ taskType: detected[0], description }];
  }

  // Multiple types detected but no special pattern — order them logically
  if (detected.length > 1) {
    const order: TaskType[] = [
      "research", "planning", "implementation", "refactoring",
      "testing", "code-review", "pr-creation",
    ];
    return order
      .filter((t) => detected.includes(t))
      .map((t) => ({ taskType: t, description: `${t} phase` }));
  }

  // Fallback — treat as implementation
  return [{ taskType: "implementation" as TaskType, description }];
}

/** Build dependency chain: each step depends on the previous one */
function buildDependencies(stepCount: number): number[][] {
  return Array.from({ length: stepCount }, (_, i) => (i === 0 ? [] : [i]));
}

// ─── Main Entry Point ────────────────────────────────────────────────────────

export async function decomposeTask(
  db: EngineDb,
  projectId: string,
  description: string,
  installedTools: ToolName[],
  options?: { forceTool?: ToolName },
): Promise<TaskPlan> {
  // 1. Classify the description into subtask types
  const detected = classifyDescription(description);

  // 2. Build the step sequence (may expand into multi-step flows)
  const rawSteps = buildStepSequence(description, detected);

  // 3. Get optimal routing for tool selection
  const routing = await getOptimalRouting(db, projectId, installedTools);

  // 4. For each step, resolve tool + gather cost/duration estimates
  const steps: TaskStep[] = [];
  let totalCostMin = 0;
  let totalCostMax = 0;
  let totalDurationMin = 0;
  let totalDurationMax = 0;
  const deps = buildDependencies(rawSteps.length);

  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i];

    // Tool selection: forceTool > routing > first installed tool
    let tool: ToolName;
    let confidence: number;
    let reason: string;

    if (options?.forceTool) {
      tool = options.forceTool;
      confidence = 1;
      reason = "Forced tool override";
    } else if (routing[raw.taskType]) {
      const entry = routing[raw.taskType]!;
      tool = entry.tool;
      confidence = entry.confidence;
      reason = entry.reason;
    } else {
      tool = installedTools[0];
      confidence = 0.3;
      reason = "No routing data available — using default tool";
    }

    // Cost/duration estimation from historical data
    const scores = await getTaskTypeScores(db, raw.taskType, projectId);
    const toolScore = scores.find((s) => s.tool === tool);

    let costMin: number;
    let costMax: number;
    let durationMin: number;
    let durationMax: number;

    if (toolScore && toolScore.totalRuns >= 3) {
      // Use historical data with a +/- 30% band
      costMin = toolScore.avgCostUsd * 0.7;
      costMax = toolScore.avgCostUsd * 1.3;
      durationMin = toolScore.avgDurationSecs * 0.7;
      durationMax = toolScore.avgDurationSecs * 1.3;
    } else {
      const defaults = DEFAULT_ESTIMATES[raw.taskType];
      costMin = defaults.cost.min;
      costMax = defaults.cost.max;
      durationMin = defaults.duration.min;
      durationMax = defaults.duration.max;
    }

    totalCostMin += costMin;
    totalCostMax += costMax;
    totalDurationMin += durationMin;
    totalDurationMax += durationMax;

    steps.push({
      order: i + 1,
      taskType: raw.taskType,
      description: raw.description,
      tool,
      confidence,
      reason,
      dependsOn: deps[i],
    });
  }

  return {
    steps,
    estimatedCost: { min: round(totalCostMin), max: round(totalCostMax) },
    estimatedDuration: { min: round(totalDurationMin), max: round(totalDurationMax) },
  };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
