import { eq, and, desc, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { EngineDb } from "../state/db.js";
import { agentScores, skillScores } from "../state/schema.js";
import type { TaskType } from "./scorer.js";

// ─── Agent Outcomes ────────────────────────────────────────────────────────────

export interface AgentOutcome {
  agentName: string;
  taskType: TaskType;
  projectId?: string;
  success: boolean;
  reverted: boolean;
  costUsd: number;
  durationSecs: number;
  gatesPassed: number;
  gatesTotal: number;
}

/** Record an agent task outcome and update its rolling score */
export async function recordAgentOutcome(db: EngineDb, outcome: AgentOutcome): Promise<void> {
  const conditions = [
    eq(agentScores.agentName, outcome.agentName),
    eq(agentScores.taskType, outcome.taskType),
  ];

  if (outcome.projectId) {
    conditions.push(eq(agentScores.projectId, outcome.projectId));
  } else {
    conditions.push(isNull(agentScores.projectId));
  }

  const [existing] = await db
    .select()
    .from(agentScores)
    .where(and(...conditions));

  const now = new Date().toISOString();

  if (existing) {
    const newTotal = existing.totalRuns + 1;
    const newSuccess = existing.successCount + (outcome.success ? 1 : 0);
    const newFail = existing.failCount + (outcome.success ? 0 : 1);
    const newRevert = existing.revertCount + (outcome.reverted ? 1 : 0);

    const newAvgCost =
      (existing.avgCostUsd * existing.totalRuns + outcome.costUsd) / newTotal;
    const newAvgDuration =
      (existing.avgDurationSecs * existing.totalRuns + outcome.durationSecs) /
      newTotal;

    const successRate = newSuccess / newTotal;
    const revertRate = newRevert / newTotal;
    const gatePassRate =
      outcome.gatesTotal > 0
        ? (existing.gatePassRate * existing.totalRuns +
            outcome.gatesPassed / outcome.gatesTotal) /
          newTotal
        : existing.gatePassRate;

    // Quality = 60% success rate, 20% low revert rate, 20% gate pass rate
    const qualityScore =
      successRate * 0.6 + (1 - revertRate) * 0.2 + gatePassRate * 0.2;

    await db.update(agentScores)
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
      .where(eq(agentScores.id, existing.id));
  } else {
    const gatePassRate =
      outcome.gatesTotal > 0 ? outcome.gatesPassed / outcome.gatesTotal : 0;

    await db.insert(agentScores)
      .values({
        id: nanoid(),
        agentName: outcome.agentName,
        taskType: outcome.taskType,
        projectId: outcome.projectId ?? null,
        successCount: outcome.success ? 1 : 0,
        failCount: outcome.success ? 0 : 1,
        revertCount: outcome.reverted ? 1 : 0,
        avgCostUsd: outcome.costUsd,
        avgDurationSecs: outcome.durationSecs,
        qualityScore: outcome.success ? 0.7 : 0.3,
        gatePassRate,
        totalRuns: 1,
        lastUsed: now,
        updatedAt: now,
      });
  }
}

/** Get scores for a specific agent across all task types */
export async function getAgentScores(
  db: EngineDb,
  agentName: string,
  projectId?: string,
) {
  const conditions = [eq(agentScores.agentName, agentName)];

  if (projectId) {
    conditions.push(eq(agentScores.projectId, projectId));
  }

  return db
    .select()
    .from(agentScores)
    .where(and(...conditions))
    .orderBy(desc(agentScores.qualityScore));
}

/** Get the best agent for a task type based on quality score */
export async function getBestAgentForTask(
  db: EngineDb,
  taskType: TaskType,
  projectId?: string,
  minRuns = 3,
) {
  const conditions = [eq(agentScores.taskType, taskType)];

  if (projectId) {
    conditions.push(eq(agentScores.projectId, projectId));
  }

  const scores = await db
    .select()
    .from(agentScores)
    .where(and(...conditions))
    .orderBy(desc(agentScores.qualityScore));

  const qualified = scores.filter((s) => s.totalRuns >= minRuns);
  return qualified.length > 0 ? qualified[0] : null;
}

// ─── Skill Outcomes ────────────────────────────────────────────────────────────

export interface SkillOutcome {
  skillName: string;
  mode: "guided" | "autopilot";
  taskType: TaskType;
  projectId?: string;
  success: boolean;
}

/** Record a skill outcome and update its rolling score */
export async function recordSkillOutcome(db: EngineDb, outcome: SkillOutcome): Promise<void> {
  const conditions = [
    eq(skillScores.skillName, outcome.skillName),
    eq(skillScores.mode, outcome.mode),
    eq(skillScores.taskType, outcome.taskType),
  ];

  if (outcome.projectId) {
    conditions.push(eq(skillScores.projectId, outcome.projectId));
  } else {
    conditions.push(isNull(skillScores.projectId));
  }

  const [existing] = await db
    .select()
    .from(skillScores)
    .where(and(...conditions));

  const now = new Date().toISOString();

  if (existing) {
    const newTotal = existing.totalRuns + 1;
    const newSuccess = existing.successCount + (outcome.success ? 1 : 0);
    const newFail = existing.failCount + (outcome.success ? 0 : 1);
    const qualityScore = newSuccess / newTotal;

    await db.update(skillScores)
      .set({
        successCount: newSuccess,
        failCount: newFail,
        qualityScore,
        totalRuns: newTotal,
        lastUsed: now,
        updatedAt: now,
      })
      .where(eq(skillScores.id, existing.id));
  } else {
    await db.insert(skillScores)
      .values({
        id: nanoid(),
        skillName: outcome.skillName,
        mode: outcome.mode,
        taskType: outcome.taskType,
        projectId: outcome.projectId ?? null,
        successCount: outcome.success ? 1 : 0,
        failCount: outcome.success ? 0 : 1,
        qualityScore: outcome.success ? 0.7 : 0.3,
        totalRuns: 1,
        lastUsed: now,
        updatedAt: now,
      });
  }
}

/** Get scores for a specific skill */
export async function getSkillScores(
  db: EngineDb,
  skillName: string,
  projectId?: string,
) {
  const conditions = [eq(skillScores.skillName, skillName)];

  if (projectId) {
    conditions.push(eq(skillScores.projectId, projectId));
  }

  return db
    .select()
    .from(skillScores)
    .where(and(...conditions))
    .orderBy(desc(skillScores.qualityScore));
}

