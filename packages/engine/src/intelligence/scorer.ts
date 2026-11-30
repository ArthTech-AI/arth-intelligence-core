import { eq, and, desc, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { EngineDb } from "../state/db.js";
import { toolScores } from "../state/schema.js";
import type { ToolName, ModelTier } from "@arth/shared";

export type TaskType =
  | "planning"
  | "implementation"
  | "testing"
  | "code-review"
  | "pr-creation"
  | "research"
  | "refactoring";

export interface TaskOutcome {
  tool: ToolName;
  taskType: TaskType;
  projectId?: string;
  success: boolean;
  reverted: boolean;
  /** null = the session could not be priced (unregistered model / no model id): excluded from the cost average. */
  costUsd: number | null;
  durationSecs: number;
  gatesPassed: number;
  gatesTotal: number;
  modelTier?: ModelTier;
}

/** Record a task outcome and update the tool's rolling score */
export async function recordTaskOutcome(db: EngineDb, outcome: TaskOutcome): Promise<void> {
  // Find existing score row for this tool+taskType+project
  const conditions = [
    eq(toolScores.tool, outcome.tool),
    eq(toolScores.taskType, outcome.taskType),
  ];

  if (outcome.projectId) {
    conditions.push(eq(toolScores.projectId, outcome.projectId));
  } else {
    conditions.push(isNull(toolScores.projectId));
  }

  const [existing] = await db
    .select()
    .from(toolScores)
    .where(and(...conditions));

  const now = new Date().toISOString();

  if (existing) {
    const newTotal = existing.totalRuns + 1;
    const newSuccess = existing.successCount + (outcome.success ? 1 : 0);
    const newFail = existing.failCount + (outcome.success ? 0 : 1);
    const newRevert = existing.revertCount + (outcome.reverted ? 1 : 0);

    // Running average for cost and duration
    // An unpriced run (costUsd null) leaves the cost average unchanged rather than averaging in a guess or a 0.
    const newAvgCost =
      outcome.costUsd === null
        ? existing.avgCostUsd
        : (existing.avgCostUsd * existing.totalRuns + outcome.costUsd) / newTotal;
    const newAvgDuration =
      (existing.avgDurationSecs * existing.totalRuns + outcome.durationSecs) /
      newTotal;

    // Quality = weighted: 60% success rate, 20% low revert rate, 20% gate pass rate
    // When gatePassRate is -1 (N/A), redistribute gate weight into a 2-factor formula
    const successRate = newSuccess / newTotal;
    const revertRate = newRevert / newTotal;
    const gatePassRate =
      outcome.gatesTotal > 0
        ? (existing.gatePassRate >= 0
            ? (existing.gatePassRate * existing.totalRuns +
                outcome.gatesPassed / outcome.gatesTotal) /
              newTotal
            : outcome.gatesPassed / outcome.gatesTotal)
        : existing.gatePassRate;
    const qualityScore =
      gatePassRate < 0
        ? successRate * 0.75 + (1 - revertRate) * 0.25
        : successRate * 0.6 + (1 - revertRate) * 0.2 + gatePassRate * 0.2;

    await db.update(toolScores)
      .set({
        successCount: newSuccess,
        failCount: newFail,
        revertCount: newRevert,
        avgCostUsd: newAvgCost,
        avgDurationSecs: newAvgDuration,
        qualityScore,
        gatePassRate,
        totalRuns: newTotal,
        lastUsed: now,
        updatedAt: now,
      })
      .where(eq(toolScores.id, existing.id));
  } else {
    // When no gates were run (gatesTotal=0), use sentinel -1 (N/A).
    // This avoids inflating quality scores for planning/code-review sessions.
    const gatePassRate =
      outcome.gatesTotal > 0 ? outcome.gatesPassed / outcome.gatesTotal : -1;

    const successRate = outcome.success ? 1 : 0;
    const revertRate = outcome.reverted ? 1 : 0;
    const qualityScore =
      gatePassRate < 0
        ? successRate * 0.75 + (1 - revertRate) * 0.25
        : successRate * 0.6 + (1 - revertRate) * 0.2 + gatePassRate * 0.2;

    await db.insert(toolScores)
      .values({
        id: nanoid(),
        tool: outcome.tool,
        taskType: outcome.taskType,
        projectId: outcome.projectId ?? null,
        successCount: outcome.success ? 1 : 0,
        failCount: outcome.success ? 0 : 1,
        revertCount: outcome.reverted ? 1 : 0,
        // avg_cost_usd is NOT NULL (default 0); an unpriced first run stores the column default.
        avgCostUsd: outcome.costUsd ?? 0,
        avgDurationSecs: outcome.durationSecs,
        qualityScore,
        gatePassRate,
        totalRuns: 1,
        lastUsed: now,
        updatedAt: now,
      });
  }
}

/** Get scores for a specific tool across all task types */
export async function getToolScores(
  db: EngineDb,
  tool: ToolName,
  projectId?: string,
) {
  const conditions = [eq(toolScores.tool, tool)];

  if (projectId) {
    conditions.push(eq(toolScores.projectId, projectId));
  }

  return db
    .select()
    .from(toolScores)
    .where(and(...conditions))
    .orderBy(desc(toolScores.qualityScore));
}

/** Get scores for a specific task type across all tools.
 *  Sorted by quality desc, then cost asc (so cheaper tool wins ties). */
export async function getTaskTypeScores(
  db: EngineDb,
  taskType: TaskType,
  projectId?: string,
) {
  const conditions = [eq(toolScores.taskType, taskType)];

  if (projectId) {
    conditions.push(eq(toolScores.projectId, projectId));
  }

  const rows = await db
    .select()
    .from(toolScores)
    .where(and(...conditions))
    .orderBy(desc(toolScores.qualityScore));

  // Secondary sort: when quality is tied, cheaper tool ranks first
  rows.sort((a, b) => {
    const qDiff = b.qualityScore - a.qualityScore;
    if (Math.abs(qDiff) > 0.001) return qDiff;
    return a.avgCostUsd - b.avgCostUsd;
  });

  return rows;
}

/** Get the best tool for a task type based on quality score with minimum runs threshold */
export async function getBestToolForTask(
  db: EngineDb,
  taskType: TaskType,
  projectId?: string,
  minRuns = 3,
) {
  const scores = await getTaskTypeScores(db, taskType, projectId);

  // Filter by minimum runs and return the highest quality score
  const qualified = scores.filter((s) => s.totalRuns >= minRuns);

  if (qualified.length === 0) {
    return null;
  }

  // Already sorted by qualityScore desc
  return qualified[0];
}
