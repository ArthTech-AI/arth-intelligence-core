// ─── Error classes ────────────────────────────────────────────────────────────

/** Thrown when ship phase attempts to start without ship_gate_confirmed=true. */
export class ShipGateNotConfirmed extends Error {
  constructor(runId: string) {
    super(`Ship phase cannot start: ship_gate_confirmed is not true for run ${runId}`);
    this.name = "ShipGateNotConfirmed";
  }
}

/** Thrown when a phase is skipped but its dependencies haven't been acknowledged. */
export class SkipDependencyError extends Error {
  constructor(phaseName: string, unhandled: string[]) {
    super(`Cannot skip ${phaseName}: unhandled dependencies [${unhandled.join(", ")}]`);
    this.name = "SkipDependencyError";
  }
}

/** Thrown at run start if ANTHROPIC_API_KEY is not set. FIX-A18. */
export class MissingApiKeyError extends Error {
  constructor() {
    super("ANTHROPIC_API_KEY not set — required by both SDK runner and narrator.");
    this.name = "MissingApiKeyError";
  }
}
