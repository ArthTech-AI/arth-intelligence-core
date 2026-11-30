/** Project-scoped import and report endpoints for Evaluation Attempt v1. */

import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import { evaluationAttempts, evaluationOutcomes, projects } from "../state/schema.js";
import {
  parseEvaluationAttempt,
  summarizeEvaluationAttempts,
  summarizeEvaluationEvidence,
  type EvaluationAttemptV1,
} from "../evaluation/attempt-contract.js";
import { getDb } from "./utils.js";
import { PRINCIPAL_CONTEXT_KEY, authEnforced, principalCanAccessProject, type Principal } from "./auth.js";

const MAX_ATTEMPTS_PER_REQUEST = 1_000;
const MAX_EVALUATIONS_PER_COHORT = 20;

export interface EvaluationImportBatch {
  projectId: string;
  attempts: EvaluationAttemptV1[];
}

/**
 * Parse an on-demand comparison cohort without rewriting immutable attempt
 * evidence. A cohort is a bounded set of independently imported run IDs.
 */
export function parseEvaluationCohortIds(
  evaluationId: string | undefined,
  comparisonEvaluationId: string | undefined,
): string[] {
  const ids = [evaluationId, comparisonEvaluationId]
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) throw new Error("evaluation_id is required");
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw new Error("comparison_evaluation_id must differ from evaluation_id");
  if (unique.length > MAX_EVALUATIONS_PER_COHORT) throw new Error("too many evaluation ids");
  return unique;
}

/** Validate the whole HTTP payload before opening a database write path. */
export function parseEvaluationImportBody(body: unknown): EvaluationImportBatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("body must be an object");
  }
  const { project_id: projectId, attempts } = body as Record<string, unknown>;
  if (typeof projectId !== "string" || !projectId) throw new Error("project_id is required");
  if (!Array.isArray(attempts) || attempts.length === 0 || attempts.length > MAX_ATTEMPTS_PER_REQUEST) {
    throw new Error(`attempts must contain 1-${MAX_ATTEMPTS_PER_REQUEST} records`);
  }
  // map() intentionally completes before return: one malformed record means
  // the caller receives no batch to persist, eliminating partial imports.
  return { projectId, attempts: attempts.map(parseEvaluationAttempt) };
}

function recordId(projectId: string, attemptId: string): string {
  // Never expose a potentially sensitive project identifier in a primary key.
  return createHash("sha256").update(`${projectId}\u0000${attemptId}`).digest("hex");
}

type EvaluationOutcome = "merged" | "rework_required" | "reverted" | "abandoned";

export function parseOutcomeBody(body: unknown): { projectId: string; attemptId: string; outcome: EvaluationOutcome; evidenceUrl: string | null; evidenceSha: string | null; observedAt: string; attestedBy: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const v = body as Record<string, unknown>;
  if (typeof v.project_id !== "string" || !v.project_id) throw new Error("project_id is required");
  if (typeof v.attempt_id !== "string" || !v.attempt_id) throw new Error("attempt_id is required");
  if (!( ["merged", "rework_required", "reverted", "abandoned"] as string[]).includes(String(v.outcome))) throw new Error("outcome is invalid");
  if (typeof v.observed_at !== "string" || Number.isNaN(Date.parse(v.observed_at))) throw new Error("observed_at must be an ISO timestamp");
  if (typeof v.attested_by !== "string" || !v.attested_by) throw new Error("attested_by is required");
  for (const key of ["evidence_url", "evidence_sha"] as const) if (v[key] !== undefined && v[key] !== null && typeof v[key] !== "string") throw new Error(`${key} must be a string or null`);
  return { projectId: v.project_id, attemptId: v.attempt_id, outcome: v.outcome as EvaluationOutcome,
    evidenceUrl: (v.evidence_url as string | null | undefined) ?? null, evidenceSha: (v.evidence_sha as string | null | undefined) ?? null,
    observedAt: v.observed_at, attestedBy: v.attested_by };
}

function canAccessProject(c: Context, projectId: string): boolean {
  // Local/dev mode intentionally retains its existing no-auth behavior. In an
  // auth-enabled deployment, project access is checked independently of role.
  if (!authEnforced()) return true;
  const principal = c.get(PRINCIPAL_CONTEXT_KEY) as Principal | undefined;
  return principal !== undefined && principalCanAccessProject(principal, projectId);
}

function toRow(projectId: string, attempt: EvaluationAttemptV1) {
  return {
    id: recordId(projectId, attempt.attempt_id), projectId, attemptId: attempt.attempt_id,
    evaluationId: attempt.evaluation_id, taskId: attempt.task.id, taskSet: attempt.task.set,
    taskFamily: attempt.task.family, labelSource: attempt.task.label_source,
    comparisonArm: attempt.execution.comparison_arm, harness: attempt.execution.harness,
    modelReported: attempt.execution.model_reported, status: attempt.verification.status,
    verified: attempt.verification.verified, gatesPassed: attempt.verification.gates_passed,
    effectiveCostUsd: attempt.metrics.effective_cost_usd, wallClockMs: attempt.metrics.wall_clock_ms,
    emittedAt: attempt.emitted_at, payload: attempt as unknown as Record<string, unknown>,
  };
}

export function registerEvaluationRoutes(app: Hono): void {
  /** Projects visible to this authenticated principal; never query via the dashboard DB. */
  app.get("/api/evaluations/projects", async (c) => {
    try {
      if (!authEnforced()) {
        return c.json({ projects: await getDb().select({ id: projects.id, name: projects.name }).from(projects).orderBy(projects.name) });
      }
      const principal = c.get(PRINCIPAL_CONTEXT_KEY) as Principal | undefined;
      if (!principal) return c.json({ error: "project scope unavailable" }, 403);
      const rows = principal.scope_keys.includes("*")
        ? await getDb().select({ id: projects.id, name: projects.name }).from(projects).orderBy(projects.name)
        : await getDb().select({ id: projects.id, name: projects.name }).from(projects)
          .where(inArray(projects.id, principal.scope_keys)).orderBy(projects.name);
      return c.json({ projects: rows });
    } catch (err) {
      console.error("[api/evaluations/projects] query failed:", String(err));
      return c.json({ error: "evaluation projects query failed" }, 500);
    }
  });

  app.get("/api/evaluations/runs", async (c) => {
    const projectId = c.req.query("project_id");
    if (!projectId) return c.json({ error: "project_id is required" }, 400);
    if (!canAccessProject(c, projectId)) return c.json({ error: "project scope required" }, 403);
    try {
      const rows = await getDb().select({ evaluationId: evaluationAttempts.evaluationId })
        .from(evaluationAttempts).where(eq(evaluationAttempts.projectId, projectId))
        .orderBy(desc(evaluationAttempts.emittedAt)).limit(1_000);
      return c.json({ runs: [...new Set(rows.map((row) => row.evaluationId))] });
    } catch (err) {
      console.error("[api/evaluations/runs] query failed:", String(err));
      return c.json({ error: "evaluation runs query failed" }, 500);
    }
  });

  /**
   * Import a batch already decoded from the Toolkit's attempts.jsonl. The
   * compound project/attempt key makes retries safe; validation happens before
   * the first write, so a malformed batch never partially enters the ledger.
   */
  app.post("/api/evaluations/attempts", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    let batch: EvaluationImportBatch;
    try {
      batch = parseEvaluationImportBody(body);
    } catch (err) {
      return c.json({ error: `invalid evaluation attempt: ${err instanceof Error ? err.message : "unknown error"}` }, 400);
    }
    if (!canAccessProject(c, batch.projectId)) return c.json({ error: "project scope required" }, 403);
    try {
      const inserted = await getDb().insert(evaluationAttempts).values(batch.attempts.map((a) => toRow(batch.projectId, a)))
        .onConflictDoNothing({ target: [evaluationAttempts.projectId, evaluationAttempts.attemptId] })
        .returning({ id: evaluationAttempts.id });
      return c.json({ accepted: batch.attempts.length, inserted: inserted.length, duplicates: batch.attempts.length - inserted.length }, 201);
    } catch (err) {
      console.error("[api/evaluations/attempts] ingest failed:", String(err));
      return c.json({ error: "evaluation ingest failed" }, 500);
    }
  });

  /** Attach one auditable real-world delivery outcome without mutating the attempt. */
  app.post("/api/evaluations/outcomes", async (c) => {
    let outcome;
    try { outcome = parseOutcomeBody(await c.req.json()); } catch (err) {
      return c.json({ error: `invalid evaluation outcome: ${err instanceof Error ? err.message : "unknown error"}` }, 400);
    }
    if (!canAccessProject(c, outcome.projectId)) return c.json({ error: "project scope required" }, 403);
    try {
      const exists = await getDb().select({ id: evaluationAttempts.id }).from(evaluationAttempts)
        .where(and(eq(evaluationAttempts.projectId, outcome.projectId), eq(evaluationAttempts.attemptId, outcome.attemptId))).limit(1);
      if (exists.length === 0) return c.json({ error: "evaluation attempt not found" }, 404);
      const inserted = await getDb().insert(evaluationOutcomes).values({
        id: recordId(`${outcome.projectId}:outcome`, outcome.attemptId), projectId: outcome.projectId,
        attemptId: outcome.attemptId, outcome: outcome.outcome, evidenceUrl: outcome.evidenceUrl,
        evidenceSha: outcome.evidenceSha, observedAt: outcome.observedAt, attestedBy: outcome.attestedBy,
      }).onConflictDoNothing({ target: [evaluationOutcomes.projectId, evaluationOutcomes.attemptId] }).returning({ id: evaluationOutcomes.id });
      return c.json({ accepted: true, inserted: inserted.length === 1, duplicate: inserted.length === 0 }, inserted.length === 1 ? 201 : 200);
    } catch (err) { console.error("[api/evaluations/outcomes] ingest failed:", String(err)); return c.json({ error: "evaluation outcome ingest failed" }, 500); }
  });

  /** Delivery label for one immutable attempt; absence is explicit, never inferred. */
  app.get("/api/evaluations/outcomes/:attemptId", async (c) => {
    const projectId = c.req.query("project_id");
    const attemptId = c.req.param("attemptId");
    if (!projectId) return c.json({ error: "project_id is required" }, 400);
    if (!canAccessProject(c, projectId)) return c.json({ error: "project scope required" }, 403);
    try {
      const attempts = await getDb().select({ id: evaluationAttempts.id }).from(evaluationAttempts)
        .where(and(eq(evaluationAttempts.projectId, projectId), eq(evaluationAttempts.attemptId, attemptId))).limit(1);
      if (attempts.length === 0) return c.json({ error: "evaluation attempt not found" }, 404);
      const rows = await getDb().select({ outcome: evaluationOutcomes.outcome, evidenceUrl: evaluationOutcomes.evidenceUrl,
        evidenceSha: evaluationOutcomes.evidenceSha, observedAt: evaluationOutcomes.observedAt, attestedBy: evaluationOutcomes.attestedBy })
        .from(evaluationOutcomes).where(and(eq(evaluationOutcomes.projectId, projectId), eq(evaluationOutcomes.attemptId, attemptId))).limit(1);
      const row = rows[0];
      return c.json({ attempt_id: attemptId, outcome: row?.outcome ?? null, outcome_source: row ? "delivery" : null,
        evidence_url: row?.evidenceUrl ?? null, evidence_sha: row?.evidenceSha ?? null, observed_at: row?.observedAt ?? null, attested_by: row?.attestedBy ?? null });
    } catch (err) { console.error("[api/evaluations/outcomes/:attemptId] query failed:", String(err)); return c.json({ error: "evaluation outcome query failed" }, 500); }
  });

  /** A deterministic, customer-safe proof report for one evaluation run. */
  app.get("/api/evaluations/report", async (c) => {
    const projectId = c.req.query("project_id");
    let evaluationIds: string[];
    try {
      evaluationIds = parseEvaluationCohortIds(c.req.query("evaluation_id"), c.req.query("comparison_evaluation_id"));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "evaluation_id is required" }, 400);
    }
    if (!projectId) return c.json({ error: "project_id is required" }, 400);
    if (!canAccessProject(c, projectId)) return c.json({ error: "project scope required" }, 403);
    try {
      const rows = await getDb().select({ payload: evaluationAttempts.payload, attemptId: evaluationAttempts.attemptId })
        .from(evaluationAttempts)
        .where(and(eq(evaluationAttempts.projectId, projectId), inArray(evaluationAttempts.evaluationId, evaluationIds)));
      const attempts = rows.map((r) => parseEvaluationAttempt(r.payload));
      const attemptIds = rows.map((r) => r.attemptId);
      const outcomes = attemptIds.length === 0 ? [] : await getDb().select({ outcome: evaluationOutcomes.outcome, attemptId: evaluationOutcomes.attemptId })
        .from(evaluationOutcomes).where(and(eq(evaluationOutcomes.projectId, projectId), inArray(evaluationOutcomes.attemptId, attemptIds)));
      const outcomeCounts = outcomes.reduce<Record<string, number>>((counts, row) => {
        counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
        return counts;
      }, {});
      return c.json({ project_id: projectId, evaluation_ids: evaluationIds, attempts: attempts.length,
        evidence: summarizeEvaluationEvidence(attempts, new Set(outcomes.map((outcome) => outcome.attemptId))), outcomes: { attached: outcomes.length, by_status: outcomeCounts },
        arms: summarizeEvaluationAttempts(attempts) });
    } catch (err) {
      console.error("[api/evaluations/report] query failed:", String(err));
      return c.json({ error: "evaluation report failed" }, 500);
    }
  });
}
