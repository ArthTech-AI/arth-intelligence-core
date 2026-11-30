/**
 * Insight Engine — analyzes accumulated scoring data to generate prescriptive intelligence.
 *
 * Insight format: "[Action verb] [behavior] — [data evidence with numbers]"
 * Examples:
 *   "Start with /planning — your last 4 implementation sessions averaged 3 mid-session pivots without a plan"
 *   "Enable the precheck hook — sessions with it active had 40% fewer CI failures"
 *
 * All generated insights are actionable. Non-actionable observations are excluded.
 * Max 3 insights per call, ranked by confidence.
 */
import { eq, desc, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  agentScores,
  skillScores,
  hookScores,
  sessionFacets,
  sessionInsights,
} from "../state/schema.js";

type EngineDb = Parameters<typeof import("../state/store.js").listProjects>[0];

// ─── Types ──────────────────────────────────────────────────────────────────

export interface Insight {
  id: string;
  projectId: string | null;
  insightType: string;
  category: string;
  title: string;
  description: string;
  metric: InsightMetric;
  confidence: number;
  dataPoints: number;
  actionable: boolean;
}

export interface InsightMetric {
  value: number;
  unit: string;
  comparison?: string;
  delta?: number;
}

// ─── Insight Generation ─────────────────────────────────────────────────────

/**
 * Generate prescriptive insights for a project (or globally).
 * Returns at most 3 insights, sorted by confidence, all actionable.
 *
 * @param taskType Optional filter — return only insights relevant to this task type
 */
export async function generateInsights(
  db: EngineDb,
  projectId?: string,
  taskType?: string,
): Promise<Insight[]> {
  const [agentInsights, skillInsights, hookInsights, outcomeInsights] =
    await Promise.all([
      analyzeAgentEffectiveness(db, projectId, taskType),
      analyzeSkillPatterns(db, projectId, taskType),
      analyzeHookValue(db, projectId),
      analyzeOutcomePatterns(db, projectId),
    ]);

  const all = [...agentInsights, ...skillInsights, ...hookInsights, ...outcomeInsights]
    .filter((i) => i.actionable)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 3);

  return all;
}

/**
 * Persist insights to DB, replacing stale ones for the project.
 */
export async function persistInsights(
  db: EngineDb,
  insights: Insight[],
  projectId?: string,
): Promise<{ created: number; updated: number }> {
  const now = new Date().toISOString();

  if (projectId) {
    await db.delete(sessionInsights).where(eq(sessionInsights.projectId, projectId));
  } else {
    await db.delete(sessionInsights).where(sql`${sessionInsights.projectId} IS NULL`);
  }

  let created = 0;
  for (const insight of insights) {
    await db.insert(sessionInsights).values({
      id: insight.id,
      projectId: insight.projectId,
      insightType: insight.insightType,
      category: insight.category,
      title: insight.title,
      description: insight.description,
      metric: JSON.stringify(insight.metric),
      confidence: insight.confidence,
      dataPoints: insight.dataPoints,
      actionable: insight.actionable ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    });
    created++;
  }

  return { created, updated: 0 };
}

/**
 * Load persisted insights for a project.
 */
export async function loadInsights(
  db: EngineDb,
  projectId?: string,
): Promise<Insight[]> {
  const condition = projectId
    ? eq(sessionInsights.projectId, projectId)
    : sql`${sessionInsights.projectId} IS NULL`;

  const rows = await db
    .select()
    .from(sessionInsights)
    .where(condition)
    .orderBy(desc(sessionInsights.confidence));

  return rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    insightType: row.insightType,
    category: row.category,
    title: row.title,
    description: row.description,
    metric: JSON.parse(row.metric) as InsightMetric,
    confidence: row.confidence,
    dataPoints: row.dataPoints,
    actionable: row.actionable === 1,
  }));
}

// ─── Analysis Functions ─────────────────────────────────────────────────────

async function analyzeAgentEffectiveness(
  db: EngineDb,
  projectId?: string,
  taskType?: string,
): Promise<Insight[]> {
  const insights: Insight[] = [];

  const condition = projectId
    ? eq(agentScores.projectId, projectId)
    : sql`1=1`;

  let query = db
    .select()
    .from(agentScores)
    .where(condition)
    .orderBy(desc(agentScores.totalRuns));

  const rows = await query;

  const filtered = taskType
    ? rows.filter((r) => r.taskType === taskType)
    : rows;

  const significant = filtered.filter((r) => r.totalRuns >= 3);
  if (significant.length === 0) return insights;

  // Find top performing agents by success rate
  const ranked = significant
    .map((r) => ({
      name: r.agentName,
      taskType: r.taskType,
      successRate: r.totalRuns > 0 ? r.successCount / r.totalRuns : 0,
      totalRuns: r.totalRuns,
    }))
    .sort((a, b) => b.successRate - a.successRate);

  const top = ranked[0];
  if (top && top.successRate >= 0.7) {
    const pct = Math.round(top.successRate * 100);
    insights.push({
      id: randomUUID(),
      projectId: projectId ?? null,
      insightType: "agent_effectiveness",
      category: "toolkit",
      title: `Use ${top.name} agent for ${top.taskType}`,
      description: `Use ${top.name} for ${top.taskType} tasks — it succeeds ${pct}% of the time across ${top.totalRuns} runs`,
      metric: { value: pct, unit: "% success rate" },
      confidence: Math.min(0.9, 0.5 + top.totalRuns * 0.05),
      dataPoints: top.totalRuns,
      actionable: true,
    });
  }

  // Underperforming agents — prescriptive: avoid or reconfigure
  const underperforming = ranked.filter((r) => r.successRate < 0.4 && r.totalRuns >= 5);
  for (const agent of underperforming.slice(0, 1)) {
    const pct = Math.round(agent.successRate * 100);
    insights.push({
      id: randomUUID(),
      projectId: projectId ?? null,
      insightType: "agent_effectiveness",
      category: "toolkit",
      title: `Review ${agent.name} configuration`,
      description: `Review ${agent.name} configuration for ${agent.taskType} — success rate is only ${pct}% across ${agent.totalRuns} runs`,
      metric: { value: pct, unit: "% success rate" },
      confidence: Math.min(0.85, 0.5 + agent.totalRuns * 0.04),
      dataPoints: agent.totalRuns,
      actionable: true,
    });
  }

  return insights;
}

async function analyzeSkillPatterns(
  db: EngineDb,
  projectId?: string,
  taskType?: string,
): Promise<Insight[]> {
  const insights: Insight[] = [];

  const condition = projectId
    ? eq(skillScores.projectId, projectId)
    : sql`1=1`;

  const rows = await db
    .select()
    .from(skillScores)
    .where(condition)
    .orderBy(desc(skillScores.totalRuns));

  const filtered = taskType
    ? rows.filter((r) => r.taskType === taskType)
    : rows;

  const significant = filtered.filter((r) => r.totalRuns >= 3);
  if (significant.length === 0) return insights;

  // Prescriptive: recommend high-performing skills
  for (const skill of significant.slice(0, 2)) {
    const rate = skill.totalRuns > 0 ? skill.successCount / skill.totalRuns : 0;
    if (rate >= 0.7) {
      const pct = Math.round(rate * 100);
      insights.push({
        id: randomUUID(),
        projectId: projectId ?? null,
        insightType: "skill_sequence",
        category: "workflow",
        title: `Start with /${skill.skillName}`,
        description: `Start with /${skill.skillName} before ${skill.taskType} — ${pct}% success rate across ${skill.totalRuns} runs`,
        metric: { value: pct, unit: "% success rate" },
        confidence: Math.min(0.85, 0.5 + skill.totalRuns * 0.05),
        dataPoints: skill.totalRuns,
        actionable: true,
      });
    } else if (rate < 0.4 && skill.totalRuns >= 5) {
      const pct = Math.round(rate * 100);
      insights.push({
        id: randomUUID(),
        projectId: projectId ?? null,
        insightType: "skill_sequence",
        category: "workflow",
        title: `Review /${skill.skillName} usage`,
        description: `Review when to use /${skill.skillName} — only ${pct}% success rate across ${skill.totalRuns} runs`,
        metric: { value: pct, unit: "% success rate" },
        confidence: Math.min(0.8, 0.4 + skill.totalRuns * 0.04),
        dataPoints: skill.totalRuns,
        actionable: true,
      });
    }
  }

  return insights;
}

async function analyzeHookValue(
  db: EngineDb,
  projectId?: string,
): Promise<Insight[]> {
  const insights: Insight[] = [];

  const condition = projectId
    ? eq(hookScores.projectId, projectId)
    : sql`1=1`;

  const rows = await db
    .select()
    .from(hookScores)
    .where(condition)
    .orderBy(desc(hookScores.effectivenessScore));

  const significant = rows.filter((r) => r.totalRuns >= 5);
  if (significant.length === 0) return insights;

  // Hooks that are significantly better when present
  for (const hook of significant) {
    const rateWith = hook.sessionsPresent > 0
      ? hook.successWithHook / hook.sessionsPresent
      : 0;
    const rateWithout = hook.sessionsAbsent > 0
      ? hook.successWithoutHook / hook.sessionsAbsent
      : 0;

    // Meaningful improvement: at least 10 percentage points better with hook
    if (hook.sessionsPresent >= 3 && hook.sessionsAbsent >= 3 && rateWith > rateWithout + 0.1) {
      const improvement = Math.round((rateWith - rateWithout) * 100);
      insights.push({
        id: randomUUID(),
        projectId: projectId ?? null,
        insightType: "hook_value",
        category: "toolkit",
        title: `Enable the ${hook.hookName} hook`,
        description: `Enable the ${hook.hookName} hook — sessions with it active had ${improvement}% higher success rates (${hook.sessionsPresent} with vs ${hook.sessionsAbsent} without)`,
        metric: { value: improvement, unit: "% improvement" },
        confidence: Math.min(0.9, 0.5 + hook.totalRuns * 0.03),
        dataPoints: hook.totalRuns,
        actionable: true,
      });
    }

    // Hooks that are worse when present (may indicate misconfiguration)
    if (hook.sessionsPresent >= 3 && hook.sessionsAbsent >= 3 && rateWithout > rateWith + 0.15) {
      const penalty = Math.round((rateWithout - rateWith) * 100);
      insights.push({
        id: randomUUID(),
        projectId: projectId ?? null,
        insightType: "hook_value",
        category: "toolkit",
        title: `Review ${hook.hookName} hook configuration`,
        description: `Review the ${hook.hookName} hook — sessions without it succeed ${penalty}% more often (${hook.sessionsAbsent} without vs ${hook.sessionsPresent} with)`,
        metric: { value: penalty, unit: "% penalty" },
        confidence: Math.min(0.8, 0.4 + hook.totalRuns * 0.03),
        dataPoints: hook.totalRuns,
        actionable: true,
      });
    }
  }

  return insights;
}

async function analyzeOutcomePatterns(
  db: EngineDb,
  projectId?: string,
): Promise<Insight[]> {
  const insights: Insight[] = [];

  const condition = projectId
    ? eq(sessionFacets.projectId, projectId)
    : sql`1=1`;

  const rows = await db
    .select()
    .from(sessionFacets)
    .where(condition);

  if (rows.length < 3) return insights;

  // Count outcomes
  const outcomeCounts: Record<string, number> = {};
  const frictionCounts: Record<string, number> = {};

  for (const row of rows) {
    outcomeCounts[row.outcome] = (outcomeCounts[row.outcome] ?? 0) + 1;
    try {
      const friction = JSON.parse(row.frictionCounts) as Record<string, number>;
      for (const [key, count] of Object.entries(friction)) {
        frictionCounts[key] = (frictionCounts[key] ?? 0) + count;
      }
    } catch { /* skip */ }
  }

  // Prescriptive: if low success rate, recommend pre-session planning
  const fullyOrMostly = (outcomeCounts["fully_achieved"] ?? 0) + (outcomeCounts["mostly_achieved"] ?? 0);
  const overallRate = fullyOrMostly / rows.length;

  if (overallRate < 0.6 && rows.length >= 5) {
    const failPct = Math.round((1 - overallRate) * 100);
    insights.push({
      id: randomUUID(),
      projectId: projectId ?? null,
      insightType: "behavior_pattern",
      category: "quality",
      title: "Start with /planning before implementation sessions",
      description: `Start with /planning before implementation sessions — ${failPct}% of your last ${rows.length} sessions did not fully achieve their goal`,
      metric: { value: Math.round(overallRate * 100), unit: "% success" },
      confidence: Math.min(0.85, 0.6 + rows.length * 0.02),
      dataPoints: rows.length,
      actionable: true,
    });
  }

  // Top friction point — prescriptive
  const topFrictions = Object.entries(frictionCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 1);

  if (topFrictions.length > 0) {
    const [frictionKey, frictionCount] = topFrictions[0];
    if (frictionCount >= 3) {
      const frictionLabel = frictionKey.replace(/_/g, " ");
      insights.push({
        id: randomUUID(),
        projectId: projectId ?? null,
        insightType: "behavior_pattern",
        category: "quality",
        title: `Reduce ${frictionLabel} friction`,
        description: `Reduce ${frictionLabel} friction — occurred ${frictionCount} times across your last ${rows.length} sessions`,
        metric: { value: frictionCount, unit: "occurrences" },
        confidence: Math.min(0.8, 0.5 + rows.length * 0.02),
        dataPoints: rows.length,
        actionable: true,
      });
    }
  }

  return insights;
}
