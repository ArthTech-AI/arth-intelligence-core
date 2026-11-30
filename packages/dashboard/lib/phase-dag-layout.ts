/**
 * phase-dag-layout — pure layout for the Orchestrator Control Room DAG (no React/
 * xyflow here, so it's unit-testable). Lays the run's workflow phases left-to-right
 * (helm-2/helm-3: a phase-grouped flow), one node per phase, edges between
 * consecutive phases. Status drives colour in the canvas; layout stays pure here.
 */

export type PhaseStatus = "pending" | "running" | "done" | "failed";

export interface ControlRoomStep {
  label: string;
  detail?: string;
}

export interface ControlRoomPhase {
  key: string;
  label: string;
  status: PhaseStatus;
  steps: ControlRoomStep[];
  /** Per-phase cost in USD — only populated when stored in run_phases.cost_usd. */
  costUsd?: number;
  /** Elapsed ms — derived from startedAt/endedAt; undefined when phase hasn't started. */
  elapsedMs?: number;
  /** Model used for this run (run-level, not per-phase). */
  model?: string;
  /** ISO timestamp when the phase started, for client-side live elapsed ticking. */
  startedAt?: string;
}

export interface PhaseFlowNode {
  id: string;
  label: string;
  status: PhaseStatus;
  stepCount: number;
  x: number;
  y: number;
  /** Per-phase cost USD — undefined when not stored. */
  costUsd?: number;
  /** Elapsed ms — derived from phase timestamps. */
  elapsedMs?: number;
  /** Model (run-level). */
  model?: string;
  /** ISO startedAt — for client-side live elapsed ticking on running phases. */
  startedAt?: string;
}
export interface PhaseFlowEdge {
  id: string;
  source: string;
  target: string;
  /** true once the source phase is done — drives the "completed path" styling. */
  done: boolean;
}
export interface PhaseFlow {
  nodes: PhaseFlowNode[];
  edges: PhaseFlowEdge[];
}

const X_GAP = 260;
const Y = 0;

export function buildPhaseFlow(phases: ControlRoomPhase[]): PhaseFlow {
  const nodes: PhaseFlowNode[] = phases.map((p, i) => ({
    id: p.key,
    label: p.label,
    status: p.status,
    stepCount: p.steps.length,
    x: i * X_GAP,
    y: Y,
    costUsd: p.costUsd,
    elapsedMs: p.elapsedMs,
    model: p.model,
    startedAt: p.startedAt,
  }));
  const edges: PhaseFlowEdge[] = [];
  for (let i = 0; i < phases.length - 1; i++) {
    const a = phases[i]!;
    const b = phases[i + 1]!;
    edges.push({ id: `${a.key}->${b.key}`, source: a.key, target: b.key, done: a.status === "done" });
  }
  return { nodes, edges };
}

/** The single phase that should read as "current" — first running, else first pending. */
export function currentPhaseKey(phases: ControlRoomPhase[]): string | null {
  return (
    phases.find((p) => p.status === "running")?.key ??
    phases.find((p) => p.status === "pending")?.key ??
    null
  );
}
