import { nanoid } from "nanoid";
import type { PhaseName } from "./constants.js";
import type { RunnerContext, RunnerDeps, AnsweredQuestion } from "./types.js";

// ─── Skip dependency check (FIX-A5 / EC-12) ─────────────────────────────────

/**
 * Hardcoded dependency requirements per phase.
 * Returns list of dependency names (not phaseIds — those are conceptual).
 */
export function checkSkipDependencies(phaseName: PhaseName): string[] {
  switch (phaseName) {
    case "ship":
      return ["review-pr (PR URL required)"];
    case "review_pr":
      return ["implement (commits required)"];
    case "qa":
      return ["implement (code required)"];
    case "implement":
      return ["planning (plan required)"];
    case "planning":
      return [];
  }
}

// ─── Gate await ───────────────────────────────────────────────────────────────

export function awaitGate(
  ctx: RunnerContext,
  runId: string,
  phaseId: string,
  gateType: "plan_approval" | "ship_confirmation" = "plan_approval"
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const gateMap = ctx.gateResolvers.get(runId);
    if (!gateMap) {
      reject(new Error("Run not active"));
      return;
    }
    gateMap.set(phaseId, { resolve, reject, gateType });
  });
}

// ─── QA failure decision ──────────────────────────────────────────────────────

/**
 * EC-4: /qa failed — surface a structured question to the user.
 * Halts run in awaiting_user until user picks a choice.
 * Returns: 'continue' | 'rerun_qa' | 'cancel'
 */
export async function awaitQaFailureDecision(
  runId: string,
  reason: string,
  ctx: RunnerContext,
  deps: Pick<RunnerDeps, "repo" | "bus">
): Promise<"continue" | "rerun_qa" | "cancel"> {
  const questionId = `rqn_qa_${nanoid()}`;

  // Persist to DB as a run_questions record so tab-reopen recovers it
  // We need a phaseId for the FK — find the current qa phase
  const phases = await deps.repo.listPhasesByRun(runId);
  const qaPhase = [...phases].reverse().find((p) => p.phase === "qa");
  const phaseId = qaPhase?.id ?? phases[phases.length - 1]?.id ?? "";
  if (!phaseId) {
    // No phase to anchor to — default to cancel
    return "cancel";
  }

  await deps.repo.createQuestion({
    id: questionId,
    runId,
    phaseId,
    question: `QA failed: ${reason.slice(0, 200)}. How would you like to proceed?`,
    choices: [
      "Continue to /ship anyway (QA-skipped badge will appear)",
      "Re-run QA",
      "Cancel run",
    ],
    defaultChoice: "Cancel run",
    askedAt: new Date(),
  });

  // Set run to awaiting_user so the UI halts
  await deps.repo.updateRunStatus(runId, "awaiting_user");

  deps.bus.publish({
    type: "run.question.opened",
    runId,
    phaseId,
    questionId,
    question: `QA failed: ${reason.slice(0, 200)}. How would you like to proceed?`,
    choices: [
      "Continue to /ship anyway (QA-skipped badge will appear)",
      "Re-run QA",
      "Cancel run",
    ],
    defaultChoice: "Cancel run",
    expiresAt: null,
  });

  // Await user answer via elicitation resolver map
  return new Promise<"continue" | "rerun_qa" | "cancel">((resolve) => {
    const resolvers = ctx.elicitationResolvers.get(runId);
    if (!resolvers) {
      resolve("cancel");
      return;
    }
    resolvers.set(questionId, (answer: string) => {
      const lower = answer.toLowerCase();
      if (lower.includes("continue") || lower.includes("ship")) {
        resolve("continue");
      } else if (lower.includes("re-run") || lower.includes("rerun") || lower.includes("retry")) {
        resolve("rerun_qa");
      } else {
        resolve("cancel");
      }
    });
  });
}
