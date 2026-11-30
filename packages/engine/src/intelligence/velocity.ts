import { eq, desc, gte, and } from "drizzle-orm";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EngineDb } from "../state/db.js";
import { sessionFacets, sessions, agentScores, skillScores, hookScores } from "../state/schema.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface VelocityResult {
  score: number | null;
  label: string;
  components: {
    outcomeRate: number | null;
    toolkitCoverage: number | null;
    costEfficiency: number | null;
  };
  sessionCount: number;
  trend: "up" | "down" | "stable" | null;
  trendDelta: number | null;
  absoluteNumbers: {
    achievedCount: number;
    totalFacets: number;
    usedToolkit: number;
    availableToolkit: number;
    avgCostUsd: number;
    rollingAvgCostUsd: number;
  };
  weakestComponent: {
    name: string;
    value: number;
    suggestion: string;
  } | null;
}

export interface ToolkitCoverageResult {
  used: number;
  available: number;
  rate: number | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function countFilesInDir(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir);
    return entries.filter((f) => !f.startsWith(".")).length;
  } catch {
    return 0;
  }
}

async function getAvailableToolkitCount(): Promise<number | null> {
  const base = join(homedir(), ".claude-agents");
  try {
    await readdir(base);
  } catch {
    return null;
  }

  const [agents, skills, hooks] = await Promise.all([
    countFilesInDir(join(base, "agents")),
    countFilesInDir(join(base, "skills")),
    countFilesInDir(join(base, "hooks")),
  ]);

  return agents + skills + hooks;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Query the ratio of used agents+skills+hooks to available ones in ~/.claude-agents.
 * Returns null rate if the directory is missing.
 */
export async function getToolkitCoverageRate(
  db: EngineDb,
  projectId?: string,
): Promise<ToolkitCoverageResult> {
  const available = await getAvailableToolkitCount();

  // Count distinct names used in the last 30 days
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const agentConditions = [gte(agentScores.lastUsed, thirtyDaysAgo)];
  if (projectId) agentConditions.push(eq(agentScores.projectId, projectId));

  const skillConditions = [gte(skillScores.lastUsed, thirtyDaysAgo)];
  if (projectId) skillConditions.push(eq(skillScores.projectId, projectId));

  const hookConditions = [gte(hookScores.lastUsed, thirtyDaysAgo)];
  if (projectId) hookConditions.push(eq(hookScores.projectId, projectId));

  const [agentRows, skillRows, hookRows] = await Promise.all([
    db.select({ name: agentScores.agentName }).from(agentScores).where(and(...agentConditions)),
    db.select({ name: skillScores.skillName }).from(skillScores).where(and(...skillConditions)),
    db.select({ name: hookScores.hookName }).from(hookScores).where(and(...hookConditions)),
  ]);

  const usedAgents = new Set(agentRows.map((r) => r.name));
  const usedSkills = new Set(skillRows.map((r) => r.name));
  const usedHooks = new Set(hookRows.map((r) => r.name));
  const used = usedAgents.size + usedSkills.size + usedHooks.size;

  if (available === null) {
    return { used, available: 0, rate: null };
  }

  return {
    used,
    available,
    rate: available > 0 ? used / available : null,
  };
}

/**
 * Compute a velocity score (0-100) for a project.
 *
 * Formula (LOCKED): score = outcome_rate * 0.5 + toolkit_coverage * 0.3 + cost_efficiency * 0.2
 *
 * States:
 * 1. Zero sessions → null score, label "–"
 * 2. 1-2 sessions → null score, label "– (N of 3 sessions needed)"
 * 3. 3+ sessions with all 3 factors → 0-100
 * 4. 3+ sessions with partial factors → compute from available, label "Partial score (N of 3 factors)"
 */
export async function computeVelocityScore(
  db: EngineDb,
  projectId: string,
): Promise<VelocityResult> {
  // Count total sessions for this project
  const allSessions = await db
    .select({ id: sessions.id, totalCost: sessions.totalCost, startedAt: sessions.startedAt })
    .from(sessions)
    .where(eq(sessions.projectId, projectId))
    .orderBy(desc(sessions.startedAt));

  const sessionCount = allSessions.length;

  const zeroAbsolute = {
    achievedCount: 0,
    totalFacets: 0,
    usedToolkit: 0,
    availableToolkit: 0,
    avgCostUsd: 0,
    rollingAvgCostUsd: 0,
  };

  if (sessionCount === 0) {
    return {
      score: null,
      label: "–",
      components: { outcomeRate: null, toolkitCoverage: null, costEfficiency: null },
      sessionCount: 0,
      trend: null,
      trendDelta: null,
      absoluteNumbers: zeroAbsolute,
      weakestComponent: null,
    };
  }

  if (sessionCount < 3) {
    return {
      score: null,
      label: `– (${sessionCount} of 3 sessions needed)`,
      components: { outcomeRate: null, toolkitCoverage: null, costEfficiency: null },
      sessionCount,
      trend: null,
      trendDelta: null,
      absoluteNumbers: zeroAbsolute,
      weakestComponent: null,
    };
  }

  // ─── Component 1: outcome_rate ───────────────────────────────────────────
  let outcomeRate: number | null = null;
  let achievedCount = 0;
  const facetRows = await db
    .select({ outcome: sessionFacets.outcome })
    .from(sessionFacets)
    .where(eq(sessionFacets.projectId, projectId));

  if (facetRows.length > 0) {
    achievedCount = facetRows.filter(
      (r) => r.outcome === "fully_achieved" || r.outcome === "mostly_achieved",
    ).length;
    outcomeRate = achievedCount / facetRows.length;
  }

  // ─── Component 2: toolkit_coverage ──────────────────────────────────────
  const coverage = await getToolkitCoverageRate(db, projectId);
  const toolkitCoverage = coverage.rate;

  // ─── Component 3: cost_efficiency ───────────────────────────────────────
  let costEfficiency: number | null = null;
  let currentAvgCost = 0;
  let rollingAvg = 0;
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const recentSessions = allSessions.filter((s) => s.startedAt >= thirtyDaysAgo && s.totalCost !== null);

  if (recentSessions.length > 0) {
    currentAvgCost =
      recentSessions.reduce((sum, s) => sum + (s.totalCost ?? 0), 0) / recentSessions.length;

    // 30-day rolling average vs current: if current <= average, rate=1.0
    const allWithCost = allSessions.filter((s) => s.totalCost !== null);
    if (allWithCost.length > 0) {
      rollingAvg =
        allWithCost.reduce((sum, s) => sum + (s.totalCost ?? 0), 0) / allWithCost.length;
      if (currentAvgCost <= rollingAvg || rollingAvg === 0) {
        costEfficiency = 1.0;
      } else {
        costEfficiency = rollingAvg / currentAvgCost;
      }
    }
  }

  // ─── Score calculation ───────────────────────────────────────────────────
  const available = [outcomeRate, toolkitCoverage, costEfficiency].filter((v) => v !== null);
  const factorCount = available.length;

  let score: number | null = null;
  let label: string;

  if (factorCount === 0) {
    label = "–";
  } else {
    // Compute weighted score from available factors, normalizing weights
    let weightedSum = 0;
    let totalWeight = 0;

    const weights = [0.5, 0.3, 0.2];
    const values = [outcomeRate, toolkitCoverage, costEfficiency];

    for (let i = 0; i < values.length; i++) {
      if (values[i] !== null) {
        weightedSum += (values[i] as number) * weights[i];
        totalWeight += weights[i];
      }
    }

    const rawScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
    score = Math.round(rawScore * 100);

    if (factorCount === 3) {
      label = String(score);
    } else {
      label = `Partial score (${factorCount} of 3 factors)`;
    }
  }

  // ─── Trend: 7-day comparison ─────────────────────────────────────────────
  let trend: VelocityResult["trend"] = null;
  let trendDelta: number | null = null;

  if (score !== null) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const olderSessions = allSessions.filter((s) => s.startedAt < sevenDaysAgo);

    if (olderSessions.length >= 3) {
      // Compute score for older sessions to compare
      const olderFacets = await db
        .select({ outcome: sessionFacets.outcome, ingestedAt: sessionFacets.ingestedAt })
        .from(sessionFacets)
        .where(eq(sessionFacets.projectId, projectId));

      const olderFacetRows = olderFacets.filter((f) => f.ingestedAt < sevenDaysAgo);
      if (olderFacetRows.length > 0) {
        const olderAchieved = olderFacetRows.filter(
          (r) => r.outcome === "fully_achieved" || r.outcome === "mostly_achieved",
        ).length;
        const olderOutcomeRate = olderAchieved / olderFacetRows.length;
        const olderScore = Math.round(olderOutcomeRate * 0.5 * 100);
        trendDelta = score - olderScore;

        if (Math.abs(trendDelta) <= 2) {
          trend = "stable";
        } else if (trendDelta > 0) {
          trend = "up";
        } else {
          trend = "down";
        }
      }
    }
  }

  // ─── Absolute numbers ────────────────────────────────────────────────────
  const absoluteNumbers = {
    achievedCount,
    totalFacets: facetRows.length,
    usedToolkit: coverage.used,
    availableToolkit: coverage.available,
    avgCostUsd: currentAvgCost,
    rollingAvgCostUsd: rollingAvg,
  };

  // ─── Weakest component ───────────────────────────────────────────────────
  let weakestComponent: VelocityResult["weakestComponent"] = null;

  const componentValues: Array<{ name: string; value: number | null; suggestion: string }> = [
    {
      name: "outcomeRate",
      value: outcomeRate,
      suggestion: `Focus on session outcomes — ${facetRows.length - achievedCount} of ${facetRows.length} sessions missed their goal this week`,
    },
    {
      name: "toolkitCoverage",
      value: toolkitCoverage,
      suggestion: `You've used ${coverage.used} of ${coverage.available} available agents and skills. Try /qa before creating PRs`,
    },
    {
      name: "costEfficiency",
      value: costEfficiency,
      suggestion: `Your avg session costs $${currentAvgCost.toFixed(2)} vs your 30-day average of $${rollingAvg.toFixed(2)}. Start with /planning to reduce cost`,
    },
  ];

  const validComponents = componentValues.filter((c) => c.value !== null) as Array<{ name: string; value: number; suggestion: string }>;
  if (validComponents.length > 0) {
    const weakest = validComponents.reduce((min, c) => (c.value < min.value ? c : min));
    weakestComponent = { name: weakest.name, value: weakest.value, suggestion: weakest.suggestion };
  }

  return {
    score,
    label,
    components: {
      outcomeRate,
      toolkitCoverage,
      costEfficiency,
    },
    sessionCount,
    trend,
    trendDelta,
    absoluteNumbers,
    weakestComponent,
  };
}
