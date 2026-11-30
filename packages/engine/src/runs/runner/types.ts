import type { OrchestrateOtelBridge } from "../orchestrate-otel-bridge.js";
import type { RunsRepo } from "../repo.js";
import type { RunEventBus } from "../../api/run-sse-bus.js";
import type { RunControlQueue } from "../control.js";
import type { Narrator } from "../narrator.js";
import type { FlagRegistry } from "../flag-registry.js";
import type { EngineDb } from "../../state/db.js";
import type { InstalledBundle } from "../bundle-discovery.js";
import type { PhaseName } from "./constants.js";

// ─── Input / output types ─────────────────────────────────────────────────────

export interface StartRunInput {
  runId: string;
  projectId: string;
  goal: string;
  cwd: string;
  bundles: InstalledBundle[];
  phaseFlags?: Partial<Record<PhaseName, string[]>>;
  skipQa?: boolean;
  autoApprovePlan?: boolean;
}

// ─── Awaiting-gate resolver ───────────────────────────────────────────────────
// Runner awaits a promise; API layer resolves it when user approves/rejects

export interface GateResolver {
  resolve: (approved: boolean) => void;
  reject: (err: Error) => void;
  gateType: "plan_approval" | "ship_confirmation";
}

// ─── Phase resumption (AskUserQuestion) ─────────────────────────────────────
// When a phase is halted via AskUserQuestion intercept, the runner stores a
// resumption resolver so answerQuestion can unblock the phase chain loop once
// all questions are answered.

/** Q&A pair captured when user answers an AskUserQuestion. */
export interface AnsweredQuestion {
  question: string;
  answer: string;
}

export interface PhaseResumptionResolver {
  resolve: (answers: AnsweredQuestion[]) => void;
  reject: (err: Error) => void;
  /** IDs of all questions that were persisted for this AskUserQuestion intercept. */
  questionIds: string[];
  /** Original question text keyed by questionId (for building augmented prompt). */
  questionTexts: Map<string, string>;
}

// ─── Runner ───────────────────────────────────────────────────────────────────

/** Arguments for executePhase — one phase invocation. */
export interface ExecutePhaseOptions {
  runId: string;
  projectId: string;
  phaseName: PhaseName;
  phaseIdx: number;
  goal: string;
  cwd: string;
  bundles: InstalledBundle[];
  flags: string[];
  abortController: AbortController;
  autoApprovePlan?: boolean;
}

/** Shared mutable state for a single RunRunner instance, passed to standalone functions. */
export interface RunnerContext {
  elicitationResolvers: Map<string, Map<string, (answer: string) => void>>;
  gateResolvers: Map<string, Map<string, GateResolver>>;
  phaseResumptionResolvers: Map<string, PhaseResumptionResolver>;
  approvedGateFlags: Map<string, Record<string, string[]>>;
  activePhaseByRun: Map<string, string>;
  otelBridges: Map<string, OrchestrateOtelBridge>;
}

/** External dependencies injected into RunRunner at construction time. */
export interface RunnerDeps {
  repo: RunsRepo;
  bus: RunEventBus;
  control: RunControlQueue;
  narrator: Narrator;
  flagRegistry: FlagRegistry;
  /** #97: optional db reference for OTel bridge writes. When absent, bridge is disabled. */
  db?: EngineDb;
}
