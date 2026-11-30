/**
 * Pattern extraction — analyzes accumulated toolScores to extract learning patterns.
 *
 * Patterns are stored in the patterns table via recordPattern/queryPatterns/updatePattern.
 */

import { eq, and, desc } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { toolScores } from "../state/schema.js";
import { recordPattern, queryPatterns, updatePattern } from "../state/store.js";
import type { ToolName, PatternType } from "@arth/shared";
import type { TaskType } from "../intelligence/scorer.js";

export interface ExtractedPattern {
  type: PatternType;
  trigger: string;
  outcome: string;
  confidence: number;
}

const ALL_TASK_TYPES: TaskType[] = [
  "planning",
  "implementation",
  "testing",
  "code-review",
  "pr-creation",
  "research",
  "refactoring",
];

const MIN_RUNS = 3; // Minimum runs before extracting patterns

/**
 * Analyze toolScores and extract patterns such as:
 * - Tool preferences: which tool outperforms others for a task type
 * - Cost insights: significant cost differences between tools
 * - Risk patterns: high revert rates for specific tool+task combos
 */
export async function extractPatterns(
  db: EngineDb,
  projectId?: string,
): Promise<ExtractedPattern[]> {
  const extracted: ExtractedPattern[] = [];

  for (const taskType of ALL_TASK_TYPES) {
    const conditions = [eq(toolScores.taskType, taskType)];
    if (projectId) {
      conditions.push(eq(toolScores.projectId, projectId));
    }

    const scores = await db
      .select()
      .from(toolScores)
      .where(and(...conditions))
      .orderBy(desc(toolScores.qualityScore));

    if (scores.length < 2) continue;

    const qualified = scores.filter((s) => s.totalRuns >= MIN_RUNS);
    if (qualified.length < 2) continue;

    const best = qualified[0];
    const worst = qualified[qualified.length - 1];

    // Tool preference: significant quality gap
    const qualityDelta = best.qualityScore - worst.qualityScore;
    if (qualityDelta >= 0.1) {
      const bestPct = Math.round(best.qualityScore * 100);
      const worstPct = Math.round(worst.qualityScore * 100);
      extracted.push({
        type: "tool_preference",
        trigger: taskType,
        outcome: `${best.tool} consistently outperforms ${worst.tool} for ${taskType} (${bestPct}% vs ${worstPct}%)`,
        confidence: Math.min(0.95, 0.5 + (best.totalRuns + worst.totalRuns) * 0.02),
      });
    }

    // Cost insight: same quality but significant cost difference
    for (let i = 0; i < qualified.length; i++) {
      for (let j = i + 1; j < qualified.length; j++) {
        const a = qualified[i];
        const b = qualified[j];
        const qualDiff = Math.abs(a.qualityScore - b.qualityScore);
        const costDiff = Math.abs(a.avgCostUsd - b.avgCostUsd);
        const cheaper = a.avgCostUsd < b.avgCostUsd ? a : b;
        const pricier = a.avgCostUsd >= b.avgCostUsd ? a : b;

        if (
          pricier.avgCostUsd > 0 &&
          costDiff / pricier.avgCostUsd >= 0.3 && // 30%+ cost difference
          qualDiff < 0.15 // within 15% quality
        ) {
          const savingPct = Math.round((costDiff / pricier.avgCostUsd) * 100);
          const qualTradePct = Math.round(qualDiff * 100);
          extracted.push({
            type: "cost_insight",
            trigger: taskType,
            outcome: `${cheaper.tool} costs ${savingPct}% less than ${pricier.tool} for ${taskType} with ${qualTradePct}% quality tradeoff`,
            confidence: Math.min(0.9, 0.4 + (a.totalRuns + b.totalRuns) * 0.02),
          });
        }
      }
    }

    // Risk pattern: high revert rate
    for (const score of qualified) {
      const revertRate =
        score.totalRuns > 0 ? score.revertCount / score.totalRuns : 0;
      if (revertRate >= 0.15) {
        const revertPct = Math.round(revertRate * 100);
        extracted.push({
          type: "risk_pattern",
          trigger: `${taskType}:${score.tool}`,
          outcome: `${score.tool} has ${revertPct}% revert rate for ${taskType} tasks`,
          confidence: Math.min(0.9, 0.5 + score.totalRuns * 0.03),
        });
      }
    }
  }

  return extracted;
}

/**
 * Upsert patterns — creates new patterns or updates existing ones (incrementing count + confidence).
 */
export async function upsertPatterns(
  db: EngineDb,
  patterns: ExtractedPattern[],
  projectId?: string,
): Promise<{ created: number; updated: number }> {
  let created = 0;
  let updated = 0;

  for (const pattern of patterns) {
    const existing = await queryPatterns(db, pattern.type, pattern.trigger);

    // Check if we already have a pattern with a similar trigger
    const match = existing.find(
      (p) =>
        p.trigger === pattern.trigger &&
        (!projectId || p.projectId === projectId),
    );

    if (match) {
      await updatePattern(db, match.id, {
        outcome: pattern.outcome,
        confidence: Math.min(
          0.99,
          match.confidence + (pattern.confidence - match.confidence) * 0.3,
        ),
        count: match.count + 1,
        lastSeen: new Date().toISOString(),
      });
      updated++;
    } else {
      await recordPattern(db, {
        projectId,
        type: pattern.type,
        trigger: pattern.trigger,
        outcome: pattern.outcome,
        confidence: pattern.confidence,
      });
      created++;
    }
  }

  return { created, updated };
}
