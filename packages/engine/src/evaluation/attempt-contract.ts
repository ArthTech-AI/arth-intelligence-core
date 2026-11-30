/**
 * Evaluation Attempt v1 — the portable result contract emitted by the
 * Claude-first toolkit evaluator.
 *
 * This module has no database or HTTP dependency on purpose. Importers can
 * validate a JSONL stream at the edge, persist only accepted records, and use
 * the same deterministic summary in a CLI, API, or dashboard. Raw task and
 * prompt text are expressly outside this contract; fingerprints make repeated
 * work auditable without exporting customer content.
 */

export type AttemptStatus = "pass" | "fail" | "error";
export type LabelSource = "curated" | "outcome" | "mixed";
export type RouterOutcomeDelivery = "delivered" | "unknown-decision" | "failed" | "not-verified" | "token-unreadable";

export interface EvaluationAttemptV1 {
  schema_version: 1;
  type: "evaluation-attempt";
  attempt_id: string;
  evaluation_id: string;
  emitted_at: string;
  task: {
    id: string;
    set: string;
    set_version: string | number | null;
    family: string | null;
    lane: string | null;
    label_source: LabelSource;
    task_fingerprint: `sha256:${string}`;
    prompt_fingerprint: `sha256:${string}`;
    source_fingerprint: `sha256:${string}` | null;
  };
  execution: {
    harness: string;
    provider_arm: string;
    model_arm: string | null;
    configuration_arm: string;
    comparison_arm: string;
    replicate: number;
    hosting: string;
    base_url: string | null;
    model_reported: string | null;
  };
  reproducibility: { toolkit_sha: string; sut: string; base_sha: string; experiment: string | null };
  verification: {
    status: AttemptStatus;
    verified: boolean;
    gates_passed: boolean | null;
    gates: Record<string, unknown> | null;
    cheat_markers: unknown[];
  };
  metrics: {
    wall_clock_ms: number | null;
    effective_cost_usd: number | null;
    usage: Record<string, unknown> | null;
    num_turns: number | null;
  };
  artifacts: { diff_path: string | null };
  timestamps: { started_at: string | null; finished_at: string | null };
  /** Optional outcome link to a Router decision made outside this evaluator. */
  router: {
    decision_id: string;
    linkage: "operator-attested";
    outcome_delivery: RouterOutcomeDelivery;
  } | null;
  error: string | null;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value as JsonObject;
}

function string(value: unknown, path: string, nullable = false): string | null {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} must be a non-empty string${nullable ? " or null" : ""}`);
  return value;
}

function number(value: unknown, path: string, nullable = false): number | null {
  if (nullable && value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${path} must be a finite non-negative number${nullable ? " or null" : ""}`);
  return value;
}

function fingerprint(value: unknown, path: string, nullable = false): `sha256:${string}` | null {
  if (nullable && value === null) return null;
  const parsed = string(value, path) as string;
  if (!/^sha256:[a-f0-9]{64}$/i.test(parsed)) throw new Error(`${path} must be a sha256 fingerprint`);
  return parsed as `sha256:${string}`;
}

/** Validate one JSON-decoded attempt. Rejects raw prompt/task fields by design. */
export function parseEvaluationAttempt(value: unknown): EvaluationAttemptV1 {
  const root = object(value, "attempt");
  if (root.schema_version !== 1 || root.type !== "evaluation-attempt") throw new Error("unsupported evaluation attempt schema");
  const task = object(root.task, "task");
  if ("goal" in task || "prompt" in task || "raw_prompt" in task) throw new Error("task must not contain raw prompt or goal content");
  const execution = object(root.execution, "execution");
  const repro = object(root.reproducibility, "reproducibility");
  const verification = object(root.verification, "verification");
  const metrics = object(root.metrics, "metrics");
  const artifacts = object(root.artifacts, "artifacts");
  const timestamps = object(root.timestamps, "timestamps");
  const router = root.router === null || root.router === undefined ? null : object(root.router, "router");
  const status = string(verification.status, "verification.status") as AttemptStatus;
  if (!( ["pass", "fail", "error"] as string[]).includes(status)) throw new Error("verification.status is invalid");
  if (typeof verification.verified !== "boolean" || verification.verified !== (status !== "error")) throw new Error("verification.verified must match terminal status");
  const labelSource = string(task.label_source, "task.label_source") as LabelSource;
  if (!( ["curated", "outcome", "mixed"] as string[]).includes(labelSource)) throw new Error("task.label_source is invalid");
  if (!Number.isInteger(number(execution.replicate, "execution.replicate")) || Number(execution.replicate) < 1) throw new Error("execution.replicate must be a positive integer");
  const nullableBoolean = (v: unknown, path: string): boolean | null => {
    if (v === null) return null;
    if (typeof v !== "boolean") throw new Error(`${path} must be boolean or null`);
    return v;
  };
  if (router !== null) {
    if (!/^rd_[a-z0-9]+$/i.test(string(router.decision_id, "router.decision_id") as string)) throw new Error("router.decision_id is invalid");
    if (router.linkage !== "operator-attested") throw new Error("router.linkage is invalid");
    if (!( ["delivered", "unknown-decision", "failed", "not-verified", "token-unreadable"] as string[]).includes(string(router.outcome_delivery, "router.outcome_delivery") as string)) throw new Error("router.outcome_delivery is invalid");
  }
  return {
    schema_version: 1, type: "evaluation-attempt",
    attempt_id: string(root.attempt_id, "attempt_id") as string,
    evaluation_id: string(root.evaluation_id, "evaluation_id") as string,
    emitted_at: string(root.emitted_at, "emitted_at") as string,
    task: {
      id: string(task.id, "task.id") as string, set: string(task.set, "task.set") as string,
      set_version: typeof task.set_version === "string" || typeof task.set_version === "number" ? task.set_version : null,
      family: string(task.family, "task.family", true), lane: string(task.lane, "task.lane", true), label_source: labelSource,
      task_fingerprint: fingerprint(task.task_fingerprint, "task.task_fingerprint") as `sha256:${string}`,
      prompt_fingerprint: fingerprint(task.prompt_fingerprint, "task.prompt_fingerprint") as `sha256:${string}`,
      source_fingerprint: fingerprint(task.source_fingerprint, "task.source_fingerprint", true),
    },
    execution: {
      harness: string(execution.harness, "execution.harness") as string, provider_arm: string(execution.provider_arm, "execution.provider_arm") as string,
      model_arm: string(execution.model_arm, "execution.model_arm", true), configuration_arm: string(execution.configuration_arm, "execution.configuration_arm") as string,
      comparison_arm: string(execution.comparison_arm, "execution.comparison_arm") as string, replicate: Number(execution.replicate),
      hosting: string(execution.hosting, "execution.hosting") as string, base_url: string(execution.base_url, "execution.base_url", true), model_reported: string(execution.model_reported, "execution.model_reported", true),
    },
    reproducibility: { toolkit_sha: string(repro.toolkit_sha, "reproducibility.toolkit_sha") as string, sut: string(repro.sut, "reproducibility.sut") as string, base_sha: string(repro.base_sha, "reproducibility.base_sha") as string, experiment: string(repro.experiment, "reproducibility.experiment", true) },
    verification: { status, verified: verification.verified, gates_passed: nullableBoolean(verification.gates_passed, "verification.gates_passed"), gates: verification.gates === null ? null : object(verification.gates, "verification.gates"), cheat_markers: Array.isArray(verification.cheat_markers) ? verification.cheat_markers : (() => { throw new Error("verification.cheat_markers must be an array"); })() },
    metrics: { wall_clock_ms: number(metrics.wall_clock_ms, "metrics.wall_clock_ms", true), effective_cost_usd: number(metrics.effective_cost_usd, "metrics.effective_cost_usd", true), usage: metrics.usage === null ? null : object(metrics.usage, "metrics.usage"), num_turns: number(metrics.num_turns, "metrics.num_turns", true) },
    artifacts: { diff_path: string(artifacts.diff_path, "artifacts.diff_path", true) },
    timestamps: { started_at: string(timestamps.started_at, "timestamps.started_at", true), finished_at: string(timestamps.finished_at, "timestamps.finished_at", true) },
    router: router === null ? null : {
      decision_id: string(router.decision_id, "router.decision_id") as string,
      linkage: "operator-attested",
      outcome_delivery: string(router.outcome_delivery, "router.outcome_delivery") as RouterOutcomeDelivery,
    },
    error: string(root.error, "error", true),
  };
}

export interface EvaluationArmSummary {
  comparisonArm: string;
  attempts: number;
  verifiedAttempts: number;
  passes: number;
  passRate: number | null;
  totalCostUsd: number;
  costPerVerifiedPassUsd: number | null;
  medianWallClockMs: number | null;
}

export interface EvaluationEvidenceSummary {
  attempts: number;
  verifiedAttempts: number;
  curatedLabels: number;
  outcomeLabels: number;
  mixedLabels: number;
  linkedOutcomes: number;
  outcomeBackedAttempts: number;
  recommendationEligible: boolean;
  warning: string | null;
}

/**
 * Report truthfulness guard. This is intentionally stricter than a chart:
 * curated tasks prove a workflow can work, but cannot by themselves justify
 * learning or changing an enterprise routing policy.
 */
export function summarizeEvaluationEvidence(attempts: EvaluationAttemptV1[], linkedAttemptIds: ReadonlySet<string> = new Set()): EvaluationEvidenceSummary {
  const curatedLabels = attempts.filter((a) => a.task.label_source === "curated").length;
  const outcomeLabels = attempts.filter((a) => a.task.label_source === "outcome").length;
  const mixedLabels = attempts.filter((a) => a.task.label_source === "mixed").length;
  const verifiedAttempts = attempts.filter((a) => a.verification.verified).length;
  // A real delivery outcome is independent evidence. Count the union so a
  // task that was already labeled outcome/mixed cannot inflate confidence.
  const outcomeBacked = attempts.filter((a) => a.task.label_source !== "curated" || linkedAttemptIds.has(a.attempt_id)).length;
  const linkedOutcomes = attempts.filter((a) => linkedAttemptIds.has(a.attempt_id)).length;
  const recommendationEligible = outcomeBacked >= 20 && verifiedAttempts >= 20;
  return {
    attempts: attempts.length, verifiedAttempts, curatedLabels, outcomeLabels, mixedLabels, linkedOutcomes, outcomeBackedAttempts: outcomeBacked,
    recommendationEligible,
    warning: recommendationEligible ? null
      : outcomeBacked === 0
        ? "Informational only: all labels are curated; collect outcome-backed evidence before changing policy."
        : "Informational only: outcome-backed evidence is below the 20-attempt recommendation threshold.",
  };
}

/** A presentation-ready, deterministic summary. It makes no causal claim. */
export function summarizeEvaluationAttempts(attempts: EvaluationAttemptV1[]): EvaluationArmSummary[] {
  const groups = new Map<string, EvaluationAttemptV1[]>();
  for (const attempt of attempts) groups.set(attempt.execution.comparison_arm, [...(groups.get(attempt.execution.comparison_arm) ?? []), attempt]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([comparisonArm, rows]) => {
    const verified = rows.filter((r) => r.verification.verified);
    const passes = verified.filter((r) => r.verification.status === "pass").length;
    const durations = rows.map((r) => r.metrics.wall_clock_ms).filter((v): v is number => v !== null).sort((a, b) => a - b);
    const midpoint = Math.floor(durations.length / 2);
    const median = durations.length === 0 ? null : durations.length % 2 ? durations[midpoint]! : (durations[midpoint - 1]! + durations[midpoint]!) / 2;
    const cost = rows.reduce((total, r) => total + (r.metrics.effective_cost_usd ?? 0), 0);
    return { comparisonArm, attempts: rows.length, verifiedAttempts: verified.length, passes,
      passRate: verified.length ? passes / verified.length : null, totalCostUsd: cost,
      costPerVerifiedPassUsd: passes ? cost / passes : null, medianWallClockMs: median };
  });
}
