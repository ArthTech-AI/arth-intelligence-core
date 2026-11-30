import { desc } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import { hookScores } from "../state/schema.js";
import { recordHookOutcome, getHookScores } from "../state/store.js";
import type { RecordHookOutcomeInput } from "../state/store.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface HookEffectivenessReport {
  hookName: string;
  effectivenessScore: number; // delta: success_rate_with - success_rate_without
  successRateWith: number;
  successRateWithout: number;
  sessionsPresent: number;
  sessionsAbsent: number;
  totalRuns: number;
  verdict: "beneficial" | "neutral" | "detrimental" | "insufficient_data";
}

export interface HookAnalysis {
  hooks: HookEffectivenessReport[];
  recommended: string[];   // hooks that improve outcomes
  questionable: string[];  // hooks that may hurt outcomes
  untested: string[];      // hooks with < minRuns data
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

/** Record a hook's presence/absence and session outcome. Delegates to store. */
export async function scoreHookOutcome(
  db: EngineDb,
  input: RecordHookOutcomeInput,
): Promise<void> {
  await recordHookOutcome(db, input);
}

// ─── Analysis ────────────────────────────────────────────────────────────────

/**
 * Analyze all hooks for a project (or globally) and rank by effectiveness.
 * Returns recommendations for which hooks to keep, question, or gather more data on.
 */
export async function analyzeHookEffectiveness(
  db: EngineDb,
  projectId?: string,
  minRuns = 5,
): Promise<HookAnalysis> {
  const scores = await getHookScores(db, projectId);

  const hooks: HookEffectivenessReport[] = scores.map((s) => {
    const successRateWith = s.sessionsPresent > 0
      ? s.successWithHook / s.sessionsPresent
      : 0;
    const successRateWithout = s.sessionsAbsent > 0
      ? s.successWithoutHook / s.sessionsAbsent
      : 0;

    let verdict: HookEffectivenessReport["verdict"];
    if (s.totalRuns < minRuns) {
      verdict = "insufficient_data";
    } else if (s.effectivenessScore > 0.1) {
      verdict = "beneficial";
    } else if (s.effectivenessScore < -0.1) {
      verdict = "detrimental";
    } else {
      verdict = "neutral";
    }

    return {
      hookName: s.hookName,
      effectivenessScore: s.effectivenessScore,
      successRateWith,
      successRateWithout,
      sessionsPresent: s.sessionsPresent,
      sessionsAbsent: s.sessionsAbsent,
      totalRuns: s.totalRuns,
      verdict,
    };
  });

  return {
    hooks,
    recommended: hooks.filter((h) => h.verdict === "beneficial").map((h) => h.hookName),
    questionable: hooks.filter((h) => h.verdict === "detrimental").map((h) => h.hookName),
    untested: hooks.filter((h) => h.verdict === "insufficient_data").map((h) => h.hookName),
  };
}

/**
 * Get the top N most effective hooks across all projects.
 */
export async function getTopHooks(
  db: EngineDb,
  limit = 10,
): Promise<HookEffectivenessReport[]> {
  const scores = await db
    .select()
    .from(hookScores)
    .orderBy(desc(hookScores.effectivenessScore))
    .limit(limit);

  return scores.map((s) => ({
    hookName: s.hookName,
    effectivenessScore: s.effectivenessScore,
    successRateWith: s.sessionsPresent > 0 ? s.successWithHook / s.sessionsPresent : 0,
    successRateWithout: s.sessionsAbsent > 0 ? s.successWithoutHook / s.sessionsAbsent : 0,
    sessionsPresent: s.sessionsPresent,
    sessionsAbsent: s.sessionsAbsent,
    totalRuns: s.totalRuns,
    verdict: s.totalRuns < 5
      ? "insufficient_data" as const
      : s.effectivenessScore > 0.1
        ? "beneficial" as const
        : s.effectivenessScore < -0.1
          ? "detrimental" as const
          : "neutral" as const,
  }));
}
