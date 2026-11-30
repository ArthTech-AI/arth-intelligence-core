import { describe, expect, it } from "vitest";
import { parseEvaluationAttempt, summarizeEvaluationAttempts, summarizeEvaluationEvidence } from "../evaluation/attempt-contract.js";
import { parseEvaluationCohortIds, parseEvaluationImportBody, parseOutcomeBody } from "../server/evaluation-routes.js";

const hash = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function attempt(overrides: Record<string, unknown> = {}) {
  const base = {
    schema_version: 1, type: "evaluation-attempt", attempt_id: "attempt-1", evaluation_id: "eval-1", emitted_at: "2026-09-18T00:00:00Z",
    task: { id: "task-1", set: "customer-regressions", set_version: 1, family: "bugfix", lane: null, label_source: "curated", task_fingerprint: hash, prompt_fingerprint: hash, source_fingerprint: null },
    execution: { harness: "claude-code", provider_arm: "claude", model_arm: null, configuration_arm: "toolkit", comparison_arm: "claude", replicate: 1, hosting: "subscription", base_url: "native", model_reported: "claude-sonnet", },
    reproducibility: { toolkit_sha: "abc", sut: "customer/app", base_sha: "def", experiment: "eval:1" },
    verification: { status: "pass", verified: true, gates_passed: true, gates: { unit: { passed: true } }, cheat_markers: [] },
    metrics: { wall_clock_ms: 1000, effective_cost_usd: 0.25, usage: { input_tokens: 10 }, num_turns: 2 },
    artifacts: { diff_path: "/safe/local.diff" }, timestamps: { started_at: "2026-09-18T00:00:00Z", finished_at: "2026-09-18T00:00:01Z" }, error: null,
  };
  return { ...base, ...overrides };
}

describe("Evaluation Attempt v1", () => {
  it("accepts the Toolkit's privacy-preserving terminal evidence", () => {
    const parsed = parseEvaluationAttempt(attempt());
    expect(parsed.execution.harness).toBe("claude-code");
    expect(parsed.verification.gates_passed).toBe(true);
  });

  it("rejects raw customer prompt content and contradictory verification", () => {
    expect(() => parseEvaluationAttempt(attempt({ task: { ...attempt().task, goal: "customer secret" } }))).toThrow(/raw prompt/i);
    expect(() => parseEvaluationAttempt(attempt({ verification: { ...attempt().verification, status: "error", verified: true } }))).toThrow(/must match/i);
  });

  it("preserves an explicitly attested Router outcome link, but rejects forged linkage", () => {
    const parsed = parseEvaluationAttempt(attempt({ router: {
      decision_id: "rd_abc123", linkage: "operator-attested", outcome_delivery: "delivered",
    } }));
    expect(parsed.router).toEqual({ decision_id: "rd_abc123", linkage: "operator-attested", outcome_delivery: "delivered" });
    expect(() => parseEvaluationAttempt(attempt({ router: {
      decision_id: "not-a-router-id", linkage: "automatic", outcome_delivery: "delivered",
    } }))).toThrow(/router/i);
  });

  it("summarizes verified outcome, cost per verified pass, and median duration by arm", () => {
    const baseline = parseEvaluationAttempt(attempt());
    const toolkit = parseEvaluationAttempt(attempt({ attempt_id: "attempt-2", execution: { ...attempt().execution, comparison_arm: "claude+toolkit" }, verification: { ...attempt().verification, status: "fail", verified: true }, metrics: { ...attempt().metrics, wall_clock_ms: 3000, effective_cost_usd: 0.75 } }));
    const report = summarizeEvaluationAttempts([toolkit, baseline]);
    expect(report).toEqual([
      expect.objectContaining({ comparisonArm: "claude", attempts: 1, passes: 1, passRate: 1, costPerVerifiedPassUsd: 0.25, medianWallClockMs: 1000 }),
      expect.objectContaining({ comparisonArm: "claude+toolkit", attempts: 1, passes: 0, passRate: 0, costPerVerifiedPassUsd: null, medianWallClockMs: 3000 }),
    ]);
  });

  it("marks curated-only data informational rather than recommendation-ready", () => {
    const evidence = summarizeEvaluationEvidence([parseEvaluationAttempt(attempt())]);
    expect(evidence.recommendationEligible).toBe(false);
    expect(evidence.warning).toMatch(/curated/i);
  });

  it("counts a linked production outcome as distinct outcome-backed evidence", () => {
    const evidence = summarizeEvaluationEvidence([parseEvaluationAttempt(attempt())], new Set(["attempt-1"]));
    expect(evidence).toEqual(expect.objectContaining({ linkedOutcomes: 1, outcomeBackedAttempts: 1 }));
  });

  it("accepts a complete Toolkit-shaped import batch and rejects it atomically when one record is invalid", () => {
    const batch = parseEvaluationImportBody({ project_id: "acme-app", attempts: [attempt(), attempt({ attempt_id: "attempt-2" })] });
    expect(batch.projectId).toBe("acme-app");
    expect(batch.attempts).toHaveLength(2);
    expect(() => parseEvaluationImportBody({ project_id: "acme-app", attempts: [attempt(), { type: "evaluation-attempt" }] })).toThrow(/invalid|schema|attempt/i);
  });

  it("forms a comparison cohort from independently imported evaluation runs without rewriting evidence", () => {
    expect(parseEvaluationCohortIds("bare-run", "toolkit-run")).toEqual(["bare-run", "toolkit-run"]);
    expect(parseEvaluationCohortIds("bare-run", undefined)).toEqual(["bare-run"]);
    expect(() => parseEvaluationCohortIds("same-run", "same-run")).toThrow(/differ/i);
    expect(() => parseEvaluationCohortIds(undefined, undefined)).toThrow(/required/i);
  });

  it("accepts auditable delivery outcomes but rejects unscoped or invented states", () => {
    expect(parseOutcomeBody({ project_id: "acme-app", attempt_id: "attempt-1", outcome: "merged", evidence_url: "https://github.com/acme-corp/acme-app/pull/1", evidence_sha: "abc123", observed_at: "2026-09-19T00:00:00Z", attested_by: "github-sync" })).toEqual(expect.objectContaining({ outcome: "merged", attemptId: "attempt-1" }));
    expect(() => parseOutcomeBody({ project_id: "acme-app", attempt_id: "attempt-1", outcome: "success", observed_at: "2026-09-19T00:00:00Z", attested_by: "github-sync" })).toThrow(/outcome/i);
    expect(() => parseOutcomeBody({ project_id: "acme-app", attempt_id: "attempt-1", outcome: "merged", observed_at: "not-a-date", attested_by: "github-sync" })).toThrow(/timestamp/i);
  });
});
