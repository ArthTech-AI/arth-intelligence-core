// ─── Phase chain ──────────────────────────────────────────────────────────────

export type PhaseName = "planning" | "implement" | "qa" | "review_pr" | "ship";

export const PHASE_CHAIN: PhaseName[] = [
  "planning",
  "implement",
  "qa",
  "review_pr",
  "ship",
];

export const PHASE_PERMISSION_MODE: Record<
  PhaseName,
  "plan" | "acceptEdits" | "bypassPermissions"
> = {
  planning: "plan",
  implement: "acceptEdits",
  qa: "acceptEdits",
  review_pr: "acceptEdits",
  ship: "bypassPermissions", // only used after ship_gate_confirmed
};

// Phases that require a POST-phase gate (gate fires after SDK session completes)
// FIX-A1: ship_confirmation is a PRE-phase gate — handled inline in _executePhase before SDK starts
export const GATE_PHASES: Partial<Record<PhaseName, "plan_approval">> = {
  planning: "plan_approval",
  // ship: ship_confirmation is a pre-phase gate; see _executePhase for ship
};
