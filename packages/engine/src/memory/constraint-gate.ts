/**
 * Constraint gate (Phase 3) — composes arth-memory's
 * POST /memory/constraint-check with `shouldVerify` in orchestrate runs:
 * HARD violations gate the step to failure (with the constraint cited);
 * SOFT violations narrate and force a verification pass.
 *
 * Fail-open (F8): memory off/unreachable ⇒ gate = "skipped", never blocks.
 */

import { checkConstraints, type ConstraintViolation } from "./client.js";
import { isMemoryAttached } from "./config.js";

export interface ConstraintGateResult {
  /** pass | fail | skipped (memory off/unreachable — treated as pass) */
  gate: "pass" | "fail" | "skipped";
  hard: ConstraintViolation[];
  soft: ConstraintViolation[];
  /** Human-readable lines for run narration/UI. */
  narration: string[];
}

function cite(v: ConstraintViolation): string {
  return v.citation ? `${v.statement} (${v.citation})` : v.statement;
}

export async function constraintGate(
  task: string,
  scopeKey: string,
): Promise<ConstraintGateResult> {
  if (!isMemoryAttached()) {
    return { gate: "skipped", hard: [], soft: [], narration: [] };
  }
  const violations = await checkConstraints({ task, scope_key: scopeKey });
  if (violations === null) {
    // Memory went away mid-run — the run continues as if unguarded (F8).
    return { gate: "skipped", hard: [], soft: [], narration: [] };
  }
  const hard = violations.filter((v) => v.severity === "HARD");
  const soft = violations.filter((v) => v.severity !== "HARD");
  const narration = [
    ...hard.map((v) => `HARD constraint violated: ${cite(v)}`),
    ...soft.map((v) => `SOFT constraint: ${cite(v)}`),
  ];
  return { gate: hard.length > 0 ? "fail" : "pass", hard, soft, narration };
}
