import { eq, and, desc } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { toolScores } from "../state/schema.js";
import type { ToolName } from "@arth/shared";
import type { TaskType } from "./scorer.js";
import { getTaskTypeScores, getBestToolForTask } from "./scorer.js";

export interface CoverageGap {
  taskType: TaskType;
  missingTools: ToolName[];
  existingTools: { tool: ToolName; runs: number }[];
  suggestion: string;
}

export interface ProjectedSavings {
  totalPerRun: number;
  totalPerMonth: number; // assuming 20 runs/month baseline
  byTaskType: { taskType: TaskType; savingPerRun: number; recommendedTool: ToolName }[];
}

export interface ToolRecommendation {
  taskType: TaskType;
  currentTool: ToolName;
  recommendedTool: ToolName;
  reason: string;
  confidence: number;
  observations: number;
  potentialSaving?: number;
  qualityDelta?: number;
}

export interface RoutingEntry {
  tool: ToolName;
  confidence: number;
  reason: string;
}

export interface VerifyDecision {
  verify: boolean;
  suggestedVerifier?: ToolName;
  reason: string;
}

// Minimum data points before we're confident in a recommendation
const MIN_OBSERVATIONS_LOW_CONFIDENCE = 3;
const MIN_OBSERVATIONS_HIGH_CONFIDENCE = 10;

// Thresholds for triggering recommendations
const QUALITY_DELTA_THRESHOLD = 0.1; // 10% quality improvement needed
const COST_RATIO_THRESHOLD = 0.2; // 20% cost difference needed

// Critical task types that warrant extra scrutiny
const CRITICAL_TASK_TYPES: TaskType[] = ["testing", "code-review"];

// All possible task types for routing
const ALL_TASK_TYPES: TaskType[] = [
  "planning",
  "implementation",
  "testing",
  "code-review",
  "pr-creation",
  "research",
  "refactoring",
];

/** Get recommendations for a project based on accumulated intelligence */
export async function getRecommendations(
  db: EngineDb,
  projectId: string,
  installedTools: ToolName[],
): Promise<ToolRecommendation[]> {
  const recommendations: ToolRecommendation[] = [];

  for (const taskType of ALL_TASK_TYPES) {
    const scores = await getTaskTypeScores(db, taskType, projectId);

    if (scores.length < 2) {
      // Need at least 2 tools to compare
      continue;
    }

    // Only consider installed tools
    const installedScores = scores.filter((s) =>
      installedTools.includes(s.tool as ToolName),
    );

    if (installedScores.length < 2) {
      continue;
    }

    // For each tool that's been used, check if a better alternative exists
    for (let i = 1; i < installedScores.length; i++) {
      const current = installedScores[i];
      const best = installedScores[0]; // Sorted by qualityScore desc

      if (current.tool === best.tool) {
        continue;
      }

      const qualityDelta = best.qualityScore - current.qualityScore;
      const costDelta = current.avgCostUsd - best.avgCostUsd;

      // Only recommend if there's a meaningful quality improvement
      // or significant cost savings with similar quality
      const hasQualityGain = qualityDelta >= QUALITY_DELTA_THRESHOLD;
      const hasCostSaving =
        costDelta > 0 &&
        costDelta / Math.max(current.avgCostUsd, 0.01) >= COST_RATIO_THRESHOLD;
      const hasSimilarQuality = Math.abs(qualityDelta) < QUALITY_DELTA_THRESHOLD;

      if (!hasQualityGain && !(hasCostSaving && hasSimilarQuality)) {
        continue;
      }

      // Compute confidence based on observation count
      const totalObservations = current.totalRuns + best.totalRuns;
      let confidence: number;

      if (totalObservations >= MIN_OBSERVATIONS_HIGH_CONFIDENCE * 2) {
        confidence = 0.9;
      } else if (totalObservations >= MIN_OBSERVATIONS_HIGH_CONFIDENCE) {
        confidence = 0.7;
      } else if (totalObservations >= MIN_OBSERVATIONS_LOW_CONFIDENCE * 2) {
        confidence = 0.5;
      } else {
        confidence = 0.3;
      }

      // Build reason string
      const reasonParts: string[] = [];

      if (hasQualityGain) {
        reasonParts.push(
          `${best.tool} has ${Math.round(qualityDelta * 100)}% higher success rate for ${taskType} tasks`,
        );
      }

      if (hasCostSaving) {
        reasonParts.push(
          `${Math.round((costDelta / Math.max(current.avgCostUsd, 0.01)) * 100)}% lower cost`,
        );
      }

      const reason =
        reasonParts.length > 0
          ? reasonParts.join(" at ")
          : `${best.tool} performs better overall for ${taskType}`;

      recommendations.push({
        taskType: taskType as TaskType,
        currentTool: current.tool as ToolName,
        recommendedTool: best.tool as ToolName,
        reason,
        confidence,
        observations: totalObservations,
        potentialSaving: costDelta > 0 ? costDelta : undefined,
        qualityDelta: hasQualityGain ? qualityDelta : undefined,
      });
    }
  }

  // Sort recommendations by confidence (highest first), then by qualityDelta
  recommendations.sort((a, b) => {
    if (b.confidence !== a.confidence) {
      return b.confidence - a.confidence;
    }
    return (b.qualityDelta ?? 0) - (a.qualityDelta ?? 0);
  });

  return recommendations;
}

/** Get optimal routing map for a workflow (which tool for each phase) */
export async function getOptimalRouting(
  db: EngineDb,
  projectId: string,
  installedTools: ToolName[],
): Promise<Partial<Record<TaskType, RoutingEntry>>> {
  const routing: Partial<Record<TaskType, RoutingEntry>> = {};

  for (const taskType of ALL_TASK_TYPES) {
    const best = await getBestToolForTask(db, taskType, projectId);

    if (best && installedTools.includes(best.tool as ToolName)) {
      routing[taskType] = {
        tool: best.tool as ToolName,
        confidence:
          best.totalRuns >= MIN_OBSERVATIONS_HIGH_CONFIDENCE ? 0.9 : 0.6,
        reason: `Best quality score (${Math.round(best.qualityScore * 100)}%) across ${best.totalRuns} runs`,
      };
    } else {
      // Fall back to first installed tool (the default mapping is handled by the router)
      // Only include if we have some data
      const scores = await getTaskTypeScores(db, taskType, projectId);
      const installedScores = scores.filter((s) =>
        installedTools.includes(s.tool as ToolName),
      );

      if (installedScores.length > 0) {
        const topScore = installedScores[0];
        routing[taskType] = {
          tool: topScore.tool as ToolName,
          confidence: 0.4,
          reason: `Best available (${topScore.totalRuns} runs, insufficient data for high confidence)`,
        };
      }
    }
  }

  return routing;
}

/** Check if a specific task should be verified by a second tool */
export async function shouldVerify(
  db: EngineDb,
  tool: ToolName,
  taskType: TaskType,
  riskScore: number,
  projectId?: string,
): Promise<VerifyDecision> {
  // Always verify critical task types at high risk
  const isCriticalTask = CRITICAL_TASK_TYPES.includes(taskType);

  // Look up tool's performance data
  const conditions = [
    eq(toolScores.tool, tool),
    eq(toolScores.taskType, taskType),
  ];

  if (projectId) {
    conditions.push(eq(toolScores.projectId, projectId));
  }

  const [score] = await db
    .select()
    .from(toolScores)
    .where(and(...conditions));

  // Find best alternative tool for verification
  const allScores = await db
    .select()
    .from(toolScores)
    .where(eq(toolScores.taskType, taskType))
    .orderBy(desc(toolScores.qualityScore));

  const alternativeTools = allScores.filter((s) => s.tool !== tool);
  const suggestedVerifier =
    alternativeTools.length > 0
      ? (alternativeTools[0].tool as ToolName)
      : undefined;

  // No performance data yet — verify if high risk
  if (!score) {
    if (riskScore >= 7) {
      return {
        verify: true,
        suggestedVerifier,
        reason: `No performance data for ${tool} on ${taskType} tasks and risk score is high (${riskScore}/10)`,
      };
    }
    return {
      verify: false,
      reason: `No performance data yet, but risk score (${riskScore}/10) is acceptable`,
    };
  }

  // Check revert rate
  const revertRate =
    score.totalRuns > 0 ? score.revertCount / score.totalRuns : 0;

  if (revertRate > 0.2) {
    return {
      verify: true,
      suggestedVerifier,
      reason: `${tool} has a ${Math.round(revertRate * 100)}% revert rate for ${taskType} tasks — verification recommended`,
    };
  }

  // Check quality score + risk score combination
  if (score.qualityScore < 0.7 && riskScore >= 7) {
    return {
      verify: true,
      suggestedVerifier,
      reason: `${tool} quality score is ${Math.round(score.qualityScore * 100)}% and risk is ${riskScore}/10 — second opinion recommended`,
    };
  }

  // Critical task types get extra scrutiny
  if (isCriticalTask && riskScore >= 8) {
    return {
      verify: true,
      suggestedVerifier,
      reason: `${taskType} is a critical task type with high risk (${riskScore}/10) — verification recommended`,
    };
  }

  return {
    verify: false,
    reason: `${tool} performs well for ${taskType} (quality: ${Math.round(score.qualityScore * 100)}%, revert rate: ${Math.round(revertRate * 100)}%)`,
  };
}

/** Find task types where installed tools have no data yet */
export async function getCoverageGaps(
  db: EngineDb,
  projectId: string,
  installedTools: ToolName[],
): Promise<CoverageGap[]> {
  const gaps: CoverageGap[] = [];

  for (const taskType of ALL_TASK_TYPES) {
    const scores = await getTaskTypeScores(db, taskType, projectId);
    const toolsWithData = scores.map(s => s.tool as ToolName);
    const missing = installedTools.filter(t => !toolsWithData.includes(t));

    if (missing.length > 0 && toolsWithData.length > 0) {
      // Some tools have data, some don't — that's a gap
      gaps.push({
        taskType: taskType as TaskType,
        missingTools: missing,
        existingTools: scores.map(s => ({ tool: s.tool as ToolName, runs: s.totalRuns })),
        suggestion: `Run ${missing.join(', ')} for ${taskType} tasks — no data yet`,
      });
    }
  }

  return gaps;
}

/** Calculate total projected savings if all recommendations are followed */
export async function getProjectedSavings(
  db: EngineDb,
  projectId: string,
  installedTools: ToolName[],
): Promise<ProjectedSavings> {
  const recs = await getRecommendations(db, projectId, installedTools);

  const byTaskType: ProjectedSavings['byTaskType'] = [];
  let totalPerRun = 0;

  for (const rec of recs) {
    if (rec.potentialSaving && rec.potentialSaving > 0) {
      byTaskType.push({
        taskType: rec.taskType,
        savingPerRun: rec.potentialSaving,
        recommendedTool: rec.recommendedTool,
      });
      totalPerRun += rec.potentialSaving;
    }
  }

  return {
    totalPerRun,
    totalPerMonth: totalPerRun * 20,
    byTaskType,
  };
}
