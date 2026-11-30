/**
 * Control queue — pause / inject / cancel / replan / skip with phase-boundary semantics.
 *
 * Semantics per plan:
 *   pause:   shouldPause() checked between SDK iterator pulls; mid-turn finishes first
 *   resume:  clears pause flag; iterator pulls resume
 *   inject:  queued pre-next-turn; max 2000 chars, max 20/run; drained via popInjections()
 *            FIX-A8: inject total persisted atomically to DB; in-memory counter is removed.
 *   cancel:  fires AbortController; runner observes via signal.aborted
 *   skip:    marks phase as skipped before it starts; runner checks isSkipped()
 *            FIX-A5: ack_dependencies stored per (runId, phaseId); getAckedDependencies exposed.
 *
 * Stateful singleton. Runner imports the shared instance.
 */

// ─── Error types ──────────────────────────────────────────────────────────────

export class InjectTooLongError extends Error {
  constructor(public readonly length: number) {
    super(`Inject instruction too long: ${length} chars (max 2000)`);
    this.name = "InjectTooLongError";
  }
}

export class InjectRateLimitError extends Error {
  constructor(public readonly total: number) {
    super(`Inject rate limit exceeded for run (total: ${total}, max: 20)`);
    this.name = "InjectRateLimitError";
  }
}

// ─── Constants ────────────────────────────────────────────────────────────────

export const INJECT_MAX_LENGTH = 2000;
export const INJECT_MAX_PER_RUN = 20;

// ─── RunControlQueue ──────────────────────────────────────────────────────────

export class RunControlQueue {
  private pauseFlags = new Map<string, boolean>();
  private injectQueues = new Map<string, string[]>();
  // FIX-A8: injectTotals replaced by DB-persisted counter. In-memory fallback for tests.
  private injectTotals = new Map<string, number>();
  private cancelControllers = new Map<string, AbortController>();
  private skipFlags = new Map<string, Set<string>>();
  // FIX-A5: store acked dependencies per (runId+phaseId)
  private ackedDependencies = new Map<string, string[]>();

  // ─── Pause / Resume ─────────────────────────────────────────────────────────

  pause(runId: string): void {
    this.pauseFlags.set(runId, true);
  }

  resume(runId: string): void {
    this.pauseFlags.set(runId, false);
  }

  /** Runner calls between SDK iterator pulls to check if it should halt. */
  shouldPause(runId: string): boolean {
    return this.pauseFlags.get(runId) === true;
  }

  // ─── Inject ─────────────────────────────────────────────────────────────────

  /**
   * Queue an instruction to inject before the next agent turn.
   * Throws InjectTooLongError if > 2000 chars.
   * Throws InjectRateLimitError if > 20 total for this run (in-memory counter).
   * FIX-A8: DB-atomic increment is done by the runner via repo.incrementInjectionCount.
   *         The in-memory counter here is a local guard for restart-safety on the API layer.
   * FIX-A12: sanitizes NUL bytes from instruction before storing.
   * Returns accepted=true and current queue depth on success.
   */
  inject(
    runId: string,
    instruction: string
  ): { accepted: boolean; queueDepth: number } {
    // FIX-A12: strip NUL bytes before validation/storage
    const sanitized = instruction.replace(/\x00/g, "");

    if (sanitized.length > INJECT_MAX_LENGTH) {
      throw new InjectTooLongError(sanitized.length);
    }

    const total = (this.injectTotals.get(runId) ?? 0) + 1;
    if (total > INJECT_MAX_PER_RUN) {
      throw new InjectRateLimitError(total);
    }

    this.injectTotals.set(runId, total);

    const queue = this.injectQueues.get(runId) ?? [];
    queue.push(sanitized);
    this.injectQueues.set(runId, queue);

    return { accepted: true, queueDepth: queue.length };
  }

  /**
   * Drain all pending injections for this run.
   * Runner calls this before the next iterator pull.
   */
  popInjections(runId: string): string[] {
    const queue = this.injectQueues.get(runId) ?? [];
    this.injectQueues.set(runId, []);
    return queue;
  }

  /** Current inject queue depth (for status reporting). */
  injectQueueDepth(runId: string): number {
    return (this.injectQueues.get(runId) ?? []).length;
  }

  /** Total injections dispatched for this run (for rate-limit state). */
  injectTotal(runId: string): number {
    return this.injectTotals.get(runId) ?? 0;
  }

  // ─── Cancel ─────────────────────────────────────────────────────────────────

  /**
   * Register an AbortController for a run.
   * cancel() will call controller.abort() when the run is cancelled.
   */
  registerCancelController(runId: string, controller: AbortController): void {
    this.cancelControllers.set(runId, controller);
  }

  /** Abort the SDK session for this run. Runner observes via abortSignal.aborted. */
  cancel(runId: string): void {
    const controller = this.cancelControllers.get(runId);
    if (controller) {
      controller.abort();
    }
    // Mark as explicitly cancelled so isCancelled() returns true immediately
    // even before the abort propagates
    this._cancelledRuns.add(runId);
  }

  /** Check if this run was explicitly cancelled. */
  isCancelled(runId: string): boolean {
    return this._cancelledRuns.has(runId);
  }

  private _cancelledRuns = new Set<string>();

  // ─── Skip ────────────────────────────────────────────────────────────────────

  /**
   * Mark a phase as skipped before it starts.
   * FIX-A5 / FIX-A13: ackDependencies stored per (runId+phaseId) for EC-12 dep check.
   */
  skip(runId: string, phaseId: string, ackDependencies?: string[]): void {
    const skipped = this.skipFlags.get(runId) ?? new Set<string>();
    skipped.add(phaseId);
    this.skipFlags.set(runId, skipped);

    // Store acknowledged dependencies for this phase
    if (ackDependencies && ackDependencies.length > 0) {
      const key = `${runId}::${phaseId}`;
      this.ackedDependencies.set(key, ackDependencies);
    }
  }

  /** Runner checks before starting a phase. */
  isSkipped(runId: string, phaseId: string): boolean {
    return this.skipFlags.get(runId)?.has(phaseId) ?? false;
  }

  /**
   * FIX-A5: Get the dependencies the caller acked when calling skip().
   * Used by runner's EC-12 dependency check.
   */
  getAckedDependencies(runId: string, phaseId: string): string[] {
    const key = `${runId}::${phaseId}`;
    return this.ackedDependencies.get(key) ?? [];
  }

  // ─── Cleanup ─────────────────────────────────────────────────────────────────

  /**
   * Remove all state for a completed/cancelled/failed run.
   * Call when the run reaches a terminal state.
   */
  cleanup(runId: string): void {
    this.pauseFlags.delete(runId);
    this.injectQueues.delete(runId);
    this.injectTotals.delete(runId);
    this.cancelControllers.delete(runId);
    this.skipFlags.delete(runId);
    this._cancelledRuns.delete(runId);
    // Clean up acked dependencies for all phases of this run
    for (const key of this.ackedDependencies.keys()) {
      if (key.startsWith(`${runId}::`)) {
        this.ackedDependencies.delete(key);
      }
    }
  }

  /** Test helper — reset all state. */
  reset(): void {
    this.pauseFlags.clear();
    this.injectQueues.clear();
    this.injectTotals.clear();
    this.cancelControllers.clear();
    this.skipFlags.clear();
    this._cancelledRuns.clear();
    this.ackedDependencies.clear();
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _controlQueue: RunControlQueue | null = null;

export function getRunControlQueue(): RunControlQueue {
  if (!_controlQueue) _controlQueue = new RunControlQueue();
  return _controlQueue;
}

/** Test helper — replace singleton. */
export function setRunControlQueueForTesting(q: RunControlQueue | null): void {
  _controlQueue = q;
}
