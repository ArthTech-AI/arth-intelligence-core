import type { EngineDb } from "../state/db.js";
import type { ToolName } from "@arth/shared";
import type { FailureHandlingConfig } from "@arth/shared";
import type { TaskType } from "../intelligence/scorer.js";
import { queryPatterns } from "../state/store.js";
import { getBestToolForTask } from "../intelligence/scorer.js";

export type FailureAction =
  | { action: "retry"; tool: ToolName; reason: string }
  | { action: "fallback"; tool: ToolName; reason: string }
  | { action: "pause"; reason: string }
  | { action: "abort"; reason: string };

export interface FailureContext {
  tool: ToolName;
  taskType: TaskType;
  projectId?: string;
  error: string;
  attemptNumber: number;
  riskScore: number;
}

const DEFAULT_RISK_SCORES: Record<TaskType, number> = {
  testing: 3,
  implementation: 5,
  refactoring: 6,
  "code-review": 2,
  planning: 2,
  research: 1,
  "pr-creation": 3,
};

export async function handleFailure(
  db: EngineDb,
  context: FailureContext,
  config: FailureHandlingConfig,
): Promise<FailureAction> {
  const isHighRisk = context.riskScore >= config.riskThreshold;

  // High-risk failures
  if (isHighRisk) {
    if (config.highRisk === "abort") {
      return {
        action: "abort",
        reason: `High-risk failure (score ${context.riskScore}/${config.riskThreshold}): ${context.error}`,
      };
    }
    // config.highRisk === "pause"
    return {
      action: "pause",
      reason: `High-risk failure (score ${context.riskScore}/${config.riskThreshold}) requires human review: ${context.error}`,
    };
  }

  // Low-risk failures
  if (config.lowRisk === "auto-retry" && context.attemptNumber <= config.maxRetries) {
    return {
      action: "retry",
      tool: context.tool,
      reason: `Auto-retrying (attempt ${context.attemptNumber}/${config.maxRetries}): ${context.error}`,
    };
  }

  if (config.lowRisk === "fallback" || context.attemptNumber > config.maxRetries) {
    const alternative = await getBestToolForTask(db, context.taskType, context.projectId);

    if (alternative && alternative.tool !== context.tool) {
      return {
        action: "fallback",
        tool: alternative.tool as ToolName,
        reason: `Falling back from ${context.tool} to ${alternative.tool} (quality: ${alternative.qualityScore.toFixed(2)}): ${context.error}`,
      };
    }

    return {
      action: "pause",
      reason: `No alternative tool available for ${context.taskType}: ${context.error}`,
    };
  }

  // config.lowRisk === "pause"
  return {
    action: "pause",
    reason: `Low-risk failure paused for review: ${context.error}`,
  };
}

export async function classifyRisk(
  db: EngineDb,
  taskType: TaskType,
  projectId?: string,
): Promise<number> {
  let risk = DEFAULT_RISK_SCORES[taskType] ?? 5;

  // Check risk_pattern patterns for this taskType to adjust score
  const riskPatterns = await queryPatterns(db, "risk_pattern", taskType);

  for (const pattern of riskPatterns) {
    // If patterns show high revert rates, adjust risk upward
    if (pattern.outcome.includes("high_revert") && pattern.confidence > 0.5) {
      risk = Math.min(10, risk + Math.ceil(pattern.confidence * 3));
      break;
    }
  }

  return risk;
}
