import type { EngineDb } from "../state/db.js";
import type { ToolName } from "@arth/shared";
import type { FailureHandlingConfig } from "@arth/shared";
import { nanoid } from "nanoid";
import { recordTaskOutcome } from "../intelligence/scorer.js";
import { shouldVerify } from "../intelligence/recommender.js";
import { constraintGate, type ConstraintGateResult } from "../memory/constraint-gate.js";
import { extractPatterns, upsertPatterns } from "../learning/index.js";
import { decomposeTask } from "./decomposer.js";
import type { TaskPlan, TaskStep } from "./decomposer.js";
import { dispatchTask, isDispatchable } from "./dispatcher.js";
import type { DispatchResult } from "./dispatcher.js";
import { handleFailure, classifyRisk } from "./failure-handler.js";
import type { FailureAction } from "./failure-handler.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface OrchestratorOptions {
  dryRun?: boolean;
  skipConfirmation?: boolean;
  forceTool?: ToolName;
  installedTools?: ToolName[];
  failureHandling?: FailureHandlingConfig;
  onStepStart?: (step: TaskStep, index: number, total: number) => void;
  onStepComplete?: (step: TaskStep, result: DispatchResult) => void;
  onStepFailed?: (step: TaskStep, result: DispatchResult, action: FailureAction) => void;
  onPlanReady?: (plan: TaskPlan) => Promise<boolean>;
}

export interface StepResult {
  step: TaskStep;
  dispatch: DispatchResult;
  verified: boolean;
  /** Phase 3: arth-memory constraint gate outcome (absent when memory is off). */
  constraintGate?: ConstraintGateResult;
}

export interface OrchestratorResult {
  workflowId: string;
  plan: TaskPlan;
  steps: StepResult[];
  totalCostUsd: number;
  totalDurationSecs: number;
  success: boolean;
  abortReason?: string;
}

// ─── Default Config ─────────────────────────────────────────────────────────

const DEFAULT_FAILURE_HANDLING: FailureHandlingConfig = {
  lowRisk: "auto-retry",
  highRisk: "pause",
  maxRetries: 1,
  riskThreshold: 7,
};

const DEFAULT_INSTALLED_TOOLS: ToolName[] = ["claude-code"];

// ─── Main Orchestration Loop ────────────────────────────────────────────────

export async function orchestrate(
  db: EngineDb,
  projectId: string,
  projectPath: string,
  description: string,
  options: OrchestratorOptions = {},
): Promise<OrchestratorResult> {
  const installedTools = options.installedTools ?? DEFAULT_INSTALLED_TOOLS;
  const failureConfig = options.failureHandling ?? DEFAULT_FAILURE_HANDLING;

  // 1. Generate a workflow ID (no DB tracking — tables removed)
  const workflowId = nanoid();

  // 2. Decompose task → plan
  const plan = await decomposeTask(db, projectId, description, installedTools, {
    forceTool: options.forceTool,
  });

  // 3. Dry-run: return plan without executing
  if (options.dryRun) {
    return {
      workflowId,
      plan,
      steps: [],
      totalCostUsd: 0,
      totalDurationSecs: 0,
      success: true,
    };
  }

  // 4. Confirm plan with user (unless skipConfirmation)
  if (!options.skipConfirmation && options.onPlanReady) {
    const confirmed = await options.onPlanReady(plan);
    if (!confirmed) {
      return {
        workflowId,
        plan,
        steps: [],
        totalCostUsd: 0,
        totalDurationSecs: 0,
        success: false,
        abortReason: "User cancelled execution plan",
      };
    }
  }

  // 5. Execute steps in dependency order
  const stepResults: StepResult[] = [];
  let totalCost = 0;
  let totalDuration = 0;
  let abortReason: string | undefined;

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const taskId = nanoid();

    // Notify listener
    options.onStepStart?.(step, i, plan.steps.length);

    // Dispatch to tool
    let result = await dispatchTask(taskId, step.tool, step.description, projectPath);

    // Handle failure with retry/fallback
    let attemptNumber = 1;
    while (!result.success && attemptNumber <= failureConfig.maxRetries + 1) {
      const riskScore = await classifyRisk(db, step.taskType, projectId);
      const action = await handleFailure(db, {
        tool: step.tool,
        taskType: step.taskType,
        projectId,
        error: result.output.slice(0, 500),
        attemptNumber,
        riskScore,
      }, failureConfig);

      if (action.action === "retry") {
        attemptNumber++;
        result = await dispatchTask(taskId, action.tool, step.description, projectPath);
      } else if (action.action === "fallback") {
        result = await dispatchTask(taskId, action.tool, step.description, projectPath);
        break; // only one fallback attempt
      } else {
        // abort or pause
        options.onStepFailed?.(step, result, action);
        abortReason = action.reason;
        break;
      }
    }

    if (abortReason) {
      break;
    }

    await recordTaskOutcome(db, {
      tool: result.tool,
      taskType: step.taskType,
      projectId,
      success: result.success,
      reverted: false,
      costUsd: result.costUsd,
      durationSecs: result.durationSecs,
      gatesPassed: result.success ? 3 : 0,
      gatesTotal: 3,
    });

    totalCost += result.costUsd;
    totalDuration += result.durationSecs;

    // Check if verification is needed — composed with the arth-memory
    // constraint gate (Phase 3). The gate is fail-open: memory off ⇒ skipped.
    let verified = false;
    const riskScore = await classifyRisk(db, step.taskType, projectId);
    const verifyDecision = await shouldVerify(db, step.tool, step.taskType, riskScore, projectId);
    const gate = await constraintGate(step.description, projectId);
    for (const line of gate.narration) {
      console.log(`[orchestrate] ${line}`);
    }
    // SOFT violations narrate AND force a verification pass.
    const mustVerify = verifyDecision.verify || gate.soft.length > 0;

    if (mustVerify && verifyDecision.suggestedVerifier && isDispatchable(verifyDecision.suggestedVerifier)) {
      const verifyResult = await dispatchTask(
        `verify-${taskId}`,
        verifyDecision.suggestedVerifier,
        `Review and verify the following work: ${step.description}`,
        projectPath,
      );
      verified = verifyResult.success;
      totalCost += verifyResult.costUsd;
      totalDuration += verifyResult.durationSecs;
    }

    const stepResult: StepResult = {
      step,
      dispatch: result,
      verified,
      ...(gate.gate !== "skipped" ? { constraintGate: gate } : {}),
    };
    stepResults.push(stepResult);

    // HARD violation ⇒ gate failure: the run stops with the constraint cited.
    if (gate.gate === "fail") {
      abortReason = gate.narration[0] ?? "arth-memory HARD constraint violated";
      options.onStepFailed?.(step, result, { action: "pause", reason: abortReason });
      break;
    }

    // Notify listener
    options.onStepComplete?.(step, result);

    if (!result.success) {
      break;
    }
  }

  // 6. Extract patterns after all steps
  try {
    const patterns = await extractPatterns(db);
    if (patterns.length > 0) {
      await upsertPatterns(db, patterns);
    }
  } catch {
    // Pattern extraction is non-critical
  }

  const allSuccess = stepResults.every((r) => r.dispatch.success);

  return {
    workflowId,
    plan,
    steps: stepResults,
    totalCostUsd: totalCost,
    totalDurationSecs: totalDuration,
    success: allSuccess && !abortReason,
    abortReason,
  };
}

// Re-export sub-modules for convenience
export { decomposeTask } from "./decomposer.js";
export type { TaskPlan, TaskStep } from "./decomposer.js";
export { dispatchTask, isDispatchable, getToolCommand } from "./dispatcher.js";
export type { DispatchResult, DispatchOptions } from "./dispatcher.js";
export { handleFailure, classifyRisk } from "./failure-handler.js";
export type { FailureAction, FailureContext } from "./failure-handler.js";
