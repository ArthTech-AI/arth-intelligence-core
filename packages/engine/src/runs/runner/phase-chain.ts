import { nanoid } from "nanoid";
import { PHASE_CHAIN } from "./constants.js";
import { awaitGate, awaitQaFailureDecision } from "./gate-helpers.js";
import { flushOtelBridge, terminateRun } from "./lifecycle.js";
import { executePhase } from "./phase-executor.js";
import type { StartRunInput, RunnerContext, RunnerDeps } from "./types.js";

// ─── Local helper ─────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Crash handler factory ────────────────────────────────────────────────────

/**
 * Build the process-level crash handler for a RunRunner instance.
 * EC-1: if an unhandled rejection or uncaught exception escapes the phase chain,
 * mark all active runs as failed within 10 seconds.
 *
 * MEDIUM: filter to SDK-related rejections only.
 * The crash handler must NOT process unrelated rejections (e.g., from HTTP client
 * libraries, database drivers, or other async code running in the same process).
 * We only act when the error name or message matches a known SDK failure signature.
 *
 * @param flushBridgeFn - called per run to flush the OTel bridge; pass a bound
 *   reference to runner._flushOtelBridge so spies in tests are interceptable.
 */
export function buildCrashHandler(
  ctx: RunnerContext,
  deps: RunnerDeps,
  flushBridgeFn: (runId: string, status: "completed" | "failed" | "cancelled", costUsd: number) => Promise<void>
): (reason: unknown) => void {
  return (reason: unknown) => {
    // Filter: only handle SDK-related crashes so unrelated process rejections
    // don't spuriously mark runs as failed.
    if (reason instanceof Error) {
      const sdkNames = new Set(["SdkSessionError", "SdkProcessKillForced", "RunAborted"]);
      const isSdkName = sdkNames.has(reason.name);
      const isSdkMsg =
        reason.message.includes("sdk_process") ||
        reason.message.includes("claude-agent-sdk");
      if (!isSdkName && !isSdkMsg) {
        // Not an SDK crash — ignore so we don't false-positive other process errors.
        return;
      }
    }

    const errMsg = reason instanceof Error ? reason.message : String(reason);
    const exitCode = (reason as Record<string, unknown>)?.["exitCode"] as number | undefined;
    // Use a short deadline to keep the 10s requirement
    const deadline = setTimeout(() => {
      for (const [rId, phaseId] of ctx.activePhaseByRun.entries()) {
        void deps.repo.updatePhaseStatus(phaseId, "failed", {
          endedAt: new Date(),
          summary: `sdk_process_crashed (exit: ${exitCode ?? -1})`,
        }).catch(() => {});
        void deps.repo.compareAndSetRunStatus(
          rId,
          ["running", "planning", "paused", "awaiting_user", "awaiting_gate"],
          "failed"
        ).catch(() => {});
        // Close any open questions on the failed run so a stale row doesn't
        // render an actionable AskUserCard on a dead run.
        void deps.repo.cancelOpenQuestionsForRun(rId).catch(() => {});
        // #97: flush OTel bridge — fire and forget on the crash recovery path.
        void flushBridgeFn(rId, "failed", 0).catch(() => {});
        deps.bus.publish({
          type: "run.terminal",
          runId: rId,
          status: "failed",
          reason: `sdk_crash: ${errMsg.slice(0, 200)}`,
          costUsd: 0,
        });
      }
      ctx.activePhaseByRun.clear();
    }, 10_000);
    deadline.unref?.();
  };
}

// ─── Phase chain execution ────────────────────────────────────────────────────

export async function executePhaseChain(
  input: StartRunInput,
  abortController: AbortController,
  ctx: RunnerContext,
  deps: RunnerDeps,
): Promise<void> {
  const { runId, projectId, goal, cwd, bundles, phaseFlags, skipQa, autoApprovePlan } = input;
  let phaseIdxCounter = 0;

  try {
    for (const phaseName of PHASE_CHAIN) {
      // Skip QA if requested
      if (phaseName === "qa" && skipQa) {
        const phaseId = `rph_${nanoid()}`;
        await deps.repo.createPhase({
          id: phaseId,
          runId,
          phase: phaseName,
          phaseIdx: phaseIdxCounter++,
          status: "skipped",
          flags: [],
        });
        await deps.repo.updatePhaseStatus(phaseId, "skipped", {
          endedAt: new Date(),
        });
        deps.bus.publish({
          type: "run.phase.started",
          runId,
          phaseId,
          phase: phaseName,
          phaseIdx: phaseIdxCounter - 1,
        });
        deps.bus.publish({
          type: "run.phase.ended",
          runId,
          phaseId,
          phase: phaseName,
          phaseIdx: phaseIdxCounter - 1,
          status: "skipped",
          durationMs: 0,
          costUsd: 0,
        });
        continue;
      }

      // Check if cancelled before starting
      if (deps.control.isCancelled(runId)) {
        await terminateRun(runId, "cancelled", "Cancelled before phase start", ctx, deps);
        return;
      }

      // Check if paused before starting phase
      while (deps.control.shouldPause(runId)) {
        await deps.repo.updateRunStatus(runId, "paused");
        await sleep(500);
        if (deps.control.isCancelled(runId)) {
          await terminateRun(runId, "cancelled", "Cancelled while paused", ctx, deps);
          return;
        }
      }

      // 3.B-11: sweep expired questions before starting each phase so stale
      // open questions don't block the run indefinitely. Default expires_at is
      // 10 minutes from askedAt (set at createQuestion time); questions with
      // expires_at < now() are marked "expired" and their elicitation resolvers
      // are resolved with the empty string (default answer).
      await deps.repo.expireOverdueQuestions(runId).then((count) => {
        if (count > 0) {
          deps.bus.publish({
            type: "run.narration",
            runId,
            phaseId: null,
            kind: "system",
            payload: {
              message: `${count} question(s) expired before phase start`,
              expiredCount: count,
              phase: phaseName,
            },
            narrationSeq: -1,
          });
        }
      }).catch(() => { /* non-fatal */ });

      // #87: merge any flags approved at gate time into phase flags
      const gateFlags = ctx.approvedGateFlags.get(runId)?.[phaseName] ?? [];
      const flags = [...(phaseFlags?.[phaseName] ?? []), ...gateFlags];

      // FIX-79: phases may be re-spawned if AskUserQuestion halts them mid-execution.
      // On re-spawn, answered questions are prepended to the goal as context.
      let phaseGoal = goal;
      let phaseResult = await executePhase(
        {
          runId,
          projectId,
          phaseName,
          phaseIdx: phaseIdxCounter++,
          goal: phaseGoal,
          cwd,
          bundles,
          flags,
          abortController,
          autoApprovePlan,
        },
        ctx,
        deps,
        { awaitGateFn: awaitGate }
      );

      // Re-spawn loop: keep re-running the same phase as long as it halts for user input
      while (phaseResult.status === "awaiting_user") {
        // Transition run back to running before re-spawning
        await deps.repo.updateRunStatus(runId, "running");

        // Augment goal with the answers so the re-spawned session has context
        const answeredQuestions = phaseResult.answeredQuestions ?? [];
        if (answeredQuestions.length > 0) {
          const qaLines = answeredQuestions
            .map((qa) => `- Q: ${qa.question} → A: ${qa.answer}`)
            .join("\n");
          phaseGoal = `${goal}\n\nUser answered earlier questions:\n${qaLines}`;
        }

        phaseResult = await executePhase(
          {
            runId,
            projectId,
            phaseName,
            phaseIdx: phaseIdxCounter++,
            goal: phaseGoal,
            cwd,
            bundles,
            flags,
            abortController,
            autoApprovePlan,
          },
          ctx,
          deps,
          { awaitGateFn: awaitGate }
        );
      }

      if (phaseResult.status === "cancelled") {
        await terminateRun(runId, "cancelled", phaseResult.reason ?? "Cancelled", ctx, deps);
        return;
      }

      if (phaseResult.status === "failed") {
        // EC-D: reset ship_gate_confirmed on any phase failure
        await deps.repo.setShipGateConfirmed(runId, false);

        // EC-4: /qa failure — halt run with awaiting_user + surface user decision
        if (phaseName === "qa") {
          const qaDecision = await awaitQaFailureDecision(
            runId,
            phaseResult.reason ?? "QA tests failed",
            ctx,
            deps
          );
          if (qaDecision === "cancel") {
            await terminateRun(runId, "cancelled", "Cancelled after QA failure", ctx, deps);
            return;
          }
          if (qaDecision === "rerun_qa") {
            // Re-run QA: restart the same phase by re-running the chain from qa
            // Phase 5 simplification: treat as failure (user can use replan for retry)
            await terminateRun(runId, "failed", "QA re-run requested — use Replan to retry", ctx, deps);
            return;
          }
          if (qaDecision === "continue") {
            // EC-4: user chose to continue with QA-skipped badge
            await deps.repo.setRunQaSkipped(runId);
            // Continue to next phase — do NOT return
          }
          // Fall through to next phase in the loop
          continue;
        }

        await terminateRun(runId, "failed", phaseResult.reason ?? "Phase failed", ctx, deps);
        return;
      }

      if (phaseResult.status === "gate_rejected") {
        // EC-D: reset ship_gate_confirmed on gate rejection (run is terminating as failed)
        await deps.repo.setShipGateConfirmed(runId, false);
        await terminateRun(runId, "failed", "Plan rejected by user", ctx, deps);
        return;
      }
    }

    // All phases completed
    await deps.repo.updateRunStatus(runId, "completed", {
      endedAt: new Date(),
    });
    void deps.repo.cancelOpenQuestionsForRun(runId).catch(() => {});
    // #97: flush OTel bridge — write trace, spans, segment to DB
    await flushOtelBridge(runId, "completed", 0, ctx, deps.db);
    deps.bus.publish({
      type: "run.terminal",
      runId,
      status: "completed",
      reason: null,
      costUsd: 0,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await deps.repo.setShipGateConfirmed(runId, false);
    await terminateRun(runId, "failed", `Unexpected error: ${msg}`, ctx, deps);
  } finally {
    deps.control.cleanup(runId);
    ctx.elicitationResolvers.delete(runId);
    ctx.gateResolvers.delete(runId);
    // FIX-79: clean up any dangling resumption resolver
    ctx.phaseResumptionResolvers.delete(runId);
    // EC-1: clear active phase tracking
    ctx.activePhaseByRun.delete(runId);
    // #87: clean up gate flags
    ctx.approvedGateFlags.delete(runId);
  }
}
