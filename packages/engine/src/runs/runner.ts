/**
 * Runner — orchestrate-tab phase state machine.
 *
 * Phase walk: /planning → /implement → /qa → /review-pr → /ship
 *
 * Per plan:
 *   - AD-7: permissionMode per phase (planning=plan, implement/qa/review-pr=acceptEdits, ship=bypassPermissions)
 *   - Ship bypass only after runs.ship_gate_confirmed=true (M5 / US-5) — FIX-A1
 *   - Gates: plan_approval after /planning; ship_confirmation before /ship
 *   - DS-4: phase-transition system card on every phase boundary
 *   - DS-5: retry deferred to v1.1. Phase 2 runner does not implement in-place retry;
 *     user-driven retry is via /replan (which creates a new run). Phase 4 phase-progress.tsx
 *     shows retries as separate adjacent runs, not as rows within one run.
 *   - Phase 0: K6 abort detection, CLAUDE_AUTOPILOT=1, env propagation
 *   - EC-D: ship_gate_confirmed reset to false on phase failure
 *   - EC-B: 50MB output cap (FIX-A3: hard-stop + phase failure with 'output_cap_exceeded')
 *   - EC-H: ship_gate_locked_at set during /ship git push (FIX-A4)
 *   - FIX-A14: pending gate Promises rejected on cancel; stale awaiting_gate runs marked failed on init
 *
 * Implementation is split across focused modules under ./runner/:
 *   errors.ts       — error classes
 *   constants.ts    — phase chain, permission modes, gate phases
 *   types.ts        — interfaces (StartRunInput, RunnerContext, RunnerDeps, …)
 *   gate-helpers.ts — checkSkipDependencies, awaitGate, awaitQaFailureDecision
 *   lifecycle.ts    — flushOtelBridge, terminateRun
 *   phase-executor.ts — executePhase (the per-phase SDK session driver)
 *   phase-chain.ts  — buildCrashHandler, executePhaseChain
 *
 * This file re-exports all public symbols and hosts the RunRunner class,
 * which delegates its private methods to the standalone functions above.
 */

import { RunAborted } from "./sdk-adapter.js";
import { ClaudeAgentSdkMissingError, localRunSdkReady } from "./agent-sdk.js";
import {
  // errors
  ShipGateNotConfirmed,
  SkipDependencyError,
  MissingApiKeyError,
  // constants
  PHASE_CHAIN,
  // types
  type PhaseName,
  type StartRunInput,
  type AnsweredQuestion,
  type GateResolver,
  type PhaseResumptionResolver,
  type RunnerContext,
  type RunnerDeps,
  // gate helpers
  awaitGate,
  // lifecycle
  flushOtelBridge,
  // phase chain
  buildCrashHandler,
  executePhaseChain,
} from "./runner/index.js";
import type { OrchestrateOtelBridge } from "./orchestrate-otel-bridge.js";

// ─── Re-exports (keep all public symbols available from this module) ───────────

export {
  ShipGateNotConfirmed,
  SkipDependencyError,
  MissingApiKeyError,
  ClaudeAgentSdkMissingError,
  PHASE_CHAIN,
};
export type { PhaseName, StartRunInput, AnsweredQuestion };

// ─── #91: Re-export summarizeToolInput so existing importers (runner-events-91.test.ts)
// keep importing it from runner.js. The rest are imported for internal use.
export { summarizeToolInput } from "./phase-stats.js";

// ─── RunRunner ────────────────────────────────────────────────────────────────

export class RunRunner {
  // Map<runId, Map<questionId, resolver>>
  private elicitationResolvers = new Map<string, Map<string, (answer: string) => void>>();
  // Map<runId, Map<phaseId, gateResolver>>
  private gateResolvers = new Map<string, Map<string, GateResolver>>();
  // EC-1: track active run → current phase for crash recovery
  private activePhaseByRun = new Map<string, string>();
  // FIX-79: phase resumption resolvers for AskUserQuestion intercept.
  // Map<runId, PhaseResumptionResolver> — at most one pending resumption per run.
  private phaseResumptionResolvers = new Map<string, PhaseResumptionResolver>();
  // #87: flags from approve-plan gate — forwarded into next phase prompts.
  // Map<runId, Record<phase, string[]>>
  private approvedGateFlags = new Map<string, Record<string, string[]>>();

  // MEDIUM: track the listener max before we bump it so destroy() can restore it exactly.
  private _priorMaxListeners: number = 0;

  /** #97: Active OTel bridge per run. Lazy-created at run start. */
  private otelBridges = new Map<string, OrchestrateOtelBridge>();

  /** Cached RunnerContext wrapping this instance's Maps. Created once in constructor. */
  private readonly _runnerCtx: RunnerContext;

  private _processCrashHandler: ((reason: unknown) => void) | null = null;

  constructor(
    private readonly deps: RunnerDeps
  ) {
    // Build the RunnerContext once — holds references to the live Maps above.
    // Mutations to the Maps (from any method) are visible through _runnerCtx.
    this._runnerCtx = {
      elicitationResolvers: this.elicitationResolvers,
      gateResolvers: this.gateResolvers,
      phaseResumptionResolvers: this.phaseResumptionResolvers,
      approvedGateFlags: this.approvedGateFlags,
      activePhaseByRun: this.activePhaseByRun,
      otelBridges: this.otelBridges,
    };

    // EC-1: process-level crash recovery.
    // If an unhandled rejection or uncaught exception escapes the phase chain,
    // mark all active runs as failed within 10 seconds.
    // Use a named bound method so we can removeListener properly and avoid MaxListeners warning.
    //
    // MEDIUM: filter to SDK-related rejections only.
    // The crash handler must NOT process unrelated rejections (e.g., from HTTP client
    // libraries, database drivers, or other async code running in the same process).
    // We only act when the error name or message matches a known SDK failure signature.
    this._processCrashHandler = buildCrashHandler(
      this._runnerCtx,
      this.deps,
      // Pass a bound reference through this._flushOtelBridge so that test spies
      // (which replace _flushOtelBridge on the instance) are interceptable.
      (rId, status, costUsd) => this._flushOtelBridge(rId, status, costUsd)
    );

    // MEDIUM: track prior max before incrementing so destroy() restores it exactly.
    // Bug fix: original code used Math.max(currentMax, currentMax + 2) which always
    // evaluated to currentMax + 2, accumulating +2 per RunRunner instance forever.
    // Now we snapshot the prior value and restore on destroy().
    this._priorMaxListeners = process.getMaxListeners();
    process.setMaxListeners(this._priorMaxListeners + 2);
    process.on("unhandledRejection", this._processCrashHandler);
    process.on("uncaughtException", this._processCrashHandler);
  }

  /** Unregister process-level crash handler (call in tests or on shutdown). */
  destroy(): void {
    if (this._processCrashHandler) {
      process.removeListener("unhandledRejection", this._processCrashHandler);
      process.removeListener("uncaughtException", this._processCrashHandler);
    }
    // MEDIUM: restore the prior max listener count so each RunRunner teardown is clean.
    process.setMaxListeners(this._priorMaxListeners);
  }

  /**
   * Start a run asynchronously. Returns immediately; phases execute in background.
   * FIX-A18: throws MissingApiKeyError immediately if ANTHROPIC_API_KEY is not set,
   * and ClaudeAgentSdkMissingError if the optional Claude Agent SDK is not installed.
   */
  async startRun(input: StartRunInput): Promise<{ runId: string }> {
    const { runId } = input;

    // AD-8 / FIX-A18: preflight — halt with named error if API key missing
    if (!process.env["ANTHROPIC_API_KEY"]) {
      throw new MissingApiKeyError();
    }

    // The Claude Agent SDK is optional (not in the core image): refuse BEFORE any
    // state changes, with the one install command. The E2E mock factory needs no SDK.
    if (!(await localRunSdkReady())) {
      throw new ClaudeAgentSdkMissingError();
    }

    // Initialize elicitation resolver map for this run
    this.elicitationResolvers.set(runId, new Map());
    this.gateResolvers.set(runId, new Map());
    // FIX-79: no pending resumption at start

    // Register abort controller
    const abortController = new AbortController();
    this.deps.control.registerCancelController(runId, abortController);

    // Update run status to planning
    await this.deps.repo.updateRunStatus(runId, "planning");

    // Run phases in background — don't await
    void executePhaseChain(input, abortController, this._runnerCtx, this.deps);

    return { runId };
  }

  /**
   * Get current run state (run + phases + open questions).
   */
  async getRunState(runId: string) {
    const run = await this.deps.repo.getRun(runId);
    if (!run) throw new Error(`Run ${runId} not found`);
    const phases = await this.deps.repo.listPhasesByRun(runId);
    const openQuestions = await this.deps.repo.listOpenQuestions(runId);
    return { run, phases, openQuestions };
  }

  /**
   * Resolve an elicitation question. Called by the API answer endpoint.
   * Returns the idempotency status from the repo.
   *
   * FIX-79: if there is a pending phase resumption (AskUserQuestion intercept path)
   * and this answer satisfies the last open question in that batch, resolve the
   * resumption promise so _executePhaseChain can re-spawn the phase.
   */
  async answerQuestion(
    runId: string,
    questionId: string,
    answer: string
  ): Promise<{ status: "answered" | "already_answered" }> {
    const result = await this.deps.repo.answerQuestion(questionId, answer);
    if (result.status === "answered") {
      // MCP elicitation path: resolve the waiting promise in the runner
      const resolvers = this.elicitationResolvers.get(runId);
      const resolver = resolvers?.get(questionId);
      if (resolver) {
        resolver(answer);
        resolvers?.delete(questionId);
      }

      // FIX-79: AskUserQuestion intercept path — check if this completes the batch
      const resumption = this.phaseResumptionResolvers.get(runId);
      if (resumption && resumption.questionIds.includes(questionId)) {
        // Check if all questions in this batch are now answered
        const openQuestions = await this.deps.repo.listOpenQuestions(runId);
        const batchStillOpen = openQuestions.some((q) =>
          resumption.questionIds.includes(q.id)
        );
        if (!batchStillOpen) {
          // All batch questions answered — fetch each question row to get answers
          const answeredPairs: AnsweredQuestion[] = [];
          for (const qId of resumption.questionIds) {
            const questionText = resumption.questionTexts.get(qId) ?? "";
            // Use in-hand answer for current question; fetch from DB for prior ones
            const answerText = qId === questionId
              ? answer
              : ((await this.deps.repo.getQuestion(qId))?.answer ?? "(answered)");
            answeredPairs.push({ question: questionText, answer: answerText });
          }
          resumption.resolve(answeredPairs);
          this.phaseResumptionResolvers.delete(runId);
        }
      }
    }
    return result;
  }

  /**
   * Expose the flag registry so API routes can validate user-submitted flags.
   * #87: approve-plan route calls registry.validate() before forwarding flags.
   */
  getFlagRegistry() {
    return this.deps.flagRegistry;
  }

  /**
   * Resolve a gate (plan approval or ship confirmation).
   * FIX-A1: for ship_confirmation gate, sets ship_gate_confirmed=true in DB BEFORE resolving
   * the promise so the ship phase can read it.
   * The gateType is looked up from the stored resolver — callers don't need to pass it.
   * #87: optional flags are validated before this point by the API route.
   */
  async resolveGate(
    runId: string,
    phaseId: string,
    approved: boolean,
    flags?: Record<string, string[]>
  ): Promise<{ resolved: boolean }> {
    const gateMap = this.gateResolvers.get(runId);
    const resolver = gateMap?.get(phaseId);
    if (!resolver) return { resolved: false };

    // FIX-A1: persist ship_gate_confirmed=true BEFORE resolving the promise
    if (resolver.gateType === "ship_confirmation" && approved) {
      await this.deps.repo.setShipGateConfirmed(runId, true);
    }

    // #87: store validated flags so subsequent phases can merge them into prompts
    if (flags && Object.keys(flags).length > 0) {
      const existing = this.approvedGateFlags.get(runId) ?? {};
      for (const [phase, phaseFlags] of Object.entries(flags)) {
        existing[phase] = [...(existing[phase] ?? []), ...phaseFlags];
      }
      this.approvedGateFlags.set(runId, existing);
    }

    resolver.resolve(approved);
    gateMap?.delete(phaseId);
    return { resolved: true };
  }

  /**
   * Cancel a run. FIX-A14: reject any pending gate promise so the phase chain unblocks.
   * HIGH EC-4 fix: also resolve any pending elicitation promises (e.g. QA halt decision)
   * with "cancel" sentinel so _awaitQaFailureDecision doesn't deadlock forever.
   */
  cancelRun(runId: string): void {
    // Reject all pending gate promises for this run
    const gateMap = this.gateResolvers.get(runId);
    if (gateMap) {
      for (const resolver of gateMap.values()) {
        resolver.reject(new RunAborted(runId, -1));
      }
      gateMap.clear();
    }

    // HIGH EC-4: resolve any pending elicitation promises with "cancel" sentinel.
    // Without this, _awaitQaFailureDecision (and any other elicitation await) sits
    // forever after cancelRun() because its promise is never resolved or rejected.
    const elicitMap = this.elicitationResolvers.get(runId);
    if (elicitMap) {
      for (const resolver of elicitMap.values()) {
        resolver("cancel");
      }
      this.elicitationResolvers.delete(runId);
    }

    // FIX-79: reject any pending phase resumption so _executePhaseChain unblocks.
    const resumption = this.phaseResumptionResolvers.get(runId);
    if (resumption) {
      resumption.reject(new RunAborted(runId, -1));
      this.phaseResumptionResolvers.delete(runId);
    }

    this.deps.control.cancel(runId);
  }

  /**
   * #97: flush the run's OTel bridge to the database. Idempotent — safe to call
   * even if the bridge wasn't created (e.g., feature flag disabled or no
   * session_id was ever observed). After flushing, the bridge is removed from
   * the map so a re-run with the same id starts fresh.
   *
   * Kept as a private method (rather than inlined) so that test spies targeting
   * runner._flushOtelBridge can intercept calls from the crash handler.
   */
  private _flushOtelBridge(
    runId: string,
    runStatus: "completed" | "failed" | "cancelled",
    costUsd: number,
  ): Promise<void> {
    return flushOtelBridge(runId, runStatus, costUsd, this._runnerCtx, this.deps.db);
  }

  // ─── Legacy gate helper — kept so the class retains _awaitGate as an
  // indirect call path when tests cast to unknown and invoke it.
  // Used internally via `awaitGate(this._runnerCtx, ...)` in phase-executor.
  // The standalone `awaitGate` from gate-helpers.ts is preferred for all new code.

  // (No method-level stubs needed — all private helpers are standalone functions
  //  imported from the runner/ modules and called directly from the public methods
  //  and from the background phase chain. The public API surface is unchanged.)
}
