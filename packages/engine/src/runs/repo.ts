/**
 * Runs repository — Drizzle CRUD for runs / run_phases / run_questions / run_narration.
 *
 * Idempotency:
 *   createRun uses idempotency_key to prevent double-create (EC-11).
 *   Postgres unique violation (23505) from partial unique index → ConcurrentRunError.
 *   answerQuestion is idempotent on question_id (EC-F).
 */

import { eq, and, inArray, gt, asc, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { EngineDb } from "../state/db.js";
import {
  runs,
  runPhases,
  runQuestions,
  runNarration,
  runSecurityEvents,
} from "../state/schema.js";
import type {
  RunRow,
  RunPhaseRow,
  RunQuestionRow,
  RunNarrationRow,
  RunSecurityEventRow,
} from "../state/schema.js";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Max injections per run — mirrors control.ts INJECT_MAX_PER_RUN. */
const INJECT_MAX_PER_RUN = 20;

// ─── Error types ──────────────────────────────────────────────────────────────

/** Thrown when a concurrent-run partial unique index fires (Postgres 23505). */
export class ConcurrentRunError extends Error {
  constructor(projectId: string) {
    super(`A run is already active for project ${projectId}`);
    this.name = "ConcurrentRunError";
  }
}

// ─── Input types ──────────────────────────────────────────────────────────────

export type RunStatus =
  | "queued"
  | "planning"
  | "running"
  | "paused"
  | "awaiting_user"
  | "awaiting_gate"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Run statuses considered "in flight". Matches the partial-unique-index predicate
 * used to enforce one active run per project. Canonical source — consumers
 * (dashboard, mcp) import this rather than redefining it.
 */
export const ACTIVE_STATUSES = [
  "queued",
  "planning",
  "running",
  "paused",
  "awaiting_user",
  "awaiting_gate",
] as const satisfies readonly RunStatus[];

/** Terminal run statuses. Canonical source — see {@link ACTIVE_STATUSES}. */
export const COMPLETED_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly RunStatus[];

export type RunPhaseStatus =
  | "pending"
  | "running"
  | "awaiting_gate"
  | "awaiting_input"
  | "completed"
  | "failed"
  | "skipped";

export interface CreateRunInput {
  id: string;
  projectId: string;
  goal: string;
  status: RunStatus;
  options?: Record<string, unknown>;
  replannedFrom?: string | null;
  idempotencyKey?: string | null;
}

export interface CreatePhaseInput {
  id: string;
  runId: string;
  phase: string;
  phaseIdx: number;
  status: RunPhaseStatus;
  flags?: string[];
}

export interface CreateQuestionInput {
  id: string;
  runId: string;
  phaseId: string;
  question: string;
  choices?: string[] | null;
  defaultChoice?: string | null;
  multiSelect?: boolean | null;
  askedAt: Date;
  expiresAt?: Date | null;
}

export interface AppendNarrationInput {
  id?: string;
  runId: string;
  phaseId?: string | null;
  kind: string;
  payload: Record<string, unknown>;
}

// ─── Postgres error helpers ───────────────────────────────────────────────────

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as Record<string, unknown>;
  return (
    e["code"] === "23505" ||
    (typeof e["message"] === "string" && String(e["message"]).includes("unique"))
  );
}

/**
 * FIX-A17: Get the Postgres constraint name from a unique-violation error.
 * Postgres exposes it via err.constraint (Postgres driver) or err.meta?.target (Prisma-style).
 */
function getConstraintName(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as Record<string, unknown>;
  if (typeof e["constraint"] === "string") return e["constraint"];
  if (typeof e["constraint_name"] === "string") return e["constraint_name"];
  // Some drivers put it in detail or message
  const detail = typeof e["detail"] === "string" ? e["detail"] : "";
  const match = detail.match(/constraint "([^"]+)"/);
  return match?.[1] ?? null;
}

// ─── Repository ───────────────────────────────────────────────────────────────

export function createRunsRepo(db: EngineDb) {
  return {
    // ─── Runs ────────────────────────────────────────────────────────────────

    async createRun(
      input: CreateRunInput,
      idempotencyKey?: string | null
    ): Promise<RunRow | { existing: RunRow }> {
      const now = new Date();
      const row: typeof runs.$inferInsert = {
        id: input.id,
        projectId: input.projectId,
        goal: input.goal,
        status: input.status,
        harness: input.options?.["harness"] === "codex-cli" ? "codex-cli" : "claude-code",
        options: input.options ?? {},
        replannedFrom: input.replannedFrom ?? null,
        idempotencyKey: idempotencyKey ?? input.idempotencyKey ?? null,
        shipGateConfirmed: false,
        costUsd: input.options?.["harness"] === "codex-cli" ? null : 0,
        createdAt: now,
        updatedAt: now,
      };

      try {
        const [created] = await db.insert(runs).values(row).returning();
        if (!created) throw new Error("Insert returned no rows");
        return created;
      } catch (err) {
        if (isUniqueViolation(err)) {
          // FIX-A17: disambiguate by constraint name
          const constraint = getConstraintName(err);
          const key = idempotencyKey ?? input.idempotencyKey;

          // Idempotency key collision → return existing run.
          // When a caller supplies an idempotency_key, both runs_idempotency_key_uniq
          // AND runs_project_active_uniq can fire on the same duplicate row;
          // Postgres only reports one constraint name. So if a key was supplied,
          // always try the lookup-by-key path first regardless of which constraint
          // name was reported. Only fall through to ConcurrentRunError if no
          // existing row matches the supplied key.
          if (key) {
            const existing = await db
              .select()
              .from(runs)
              .where(eq(runs.idempotencyKey, key))
              .limit(1);
            if (existing[0]) return { existing: existing[0] };
          }

          // Active-run partial unique index → concurrent run error
          if (
            constraint === "runs_project_active_uniq" ||
            constraint === null
          ) {
            throw new ConcurrentRunError(input.projectId);
          }

          // Unknown constraint — re-throw with context
          const constraintMsg = constraint ? ` (constraint: ${constraint})` : "";
          throw new Error(
            `Unexpected unique violation${constraintMsg} while creating run for project ${input.projectId}`
          );
        }
        throw err;
      }
    },

    async getRun(id: string): Promise<RunRow | null> {
      const [row] = await db.select().from(runs).where(eq(runs.id, id)).limit(1);
      return row ?? null;
    },

    async listRunsByProject(
      projectId: string,
      statuses?: RunStatus[],
      limit = 50
    ): Promise<RunRow[]> {
      if (statuses && statuses.length > 0) {
        return db
          .select()
          .from(runs)
          .where(and(eq(runs.projectId, projectId), inArray(runs.status, statuses)))
          .orderBy(asc(runs.createdAt))
          .limit(limit);
      }
      return db
        .select()
        .from(runs)
        .where(eq(runs.projectId, projectId))
        .orderBy(asc(runs.createdAt))
        .limit(limit);
    },

    async updateRunStatus(
      id: string,
      status: RunStatus,
      fields?: Partial<RunRow>
    ): Promise<void> {
      await db
        .update(runs)
        .set({ status, ...fields, updatedAt: new Date() })
        .where(eq(runs.id, id));
    },

    async setShipGateConfirmed(id: string, val: boolean): Promise<void> {
      await db
        .update(runs)
        .set({ shipGateConfirmed: val, updatedAt: new Date() })
        .where(eq(runs.id, id));
    },

    async setShipGateLocked(id: string, locked: boolean): Promise<void> {
      await db
        .update(runs)
        .set({
          shipGateLockedAt: locked ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(eq(runs.id, id));
    },

    /**
     * EC-4: Mark a run's metadata to indicate QA was skipped (user chose to continue).
     * Sets runs.options.qa_skipped = true for ship-gate badge rendering.
     */
    async setRunQaSkipped(id: string): Promise<void> {
      // Read current options to merge
      const [row] = await db
        .select({ options: runs.options })
        .from(runs)
        .where(eq(runs.id, id))
        .limit(1);
      const currentOptions = row?.options ?? {};
      await db
        .update(runs)
        .set({
          options: { ...currentOptions, qa_skipped: true },
          updatedAt: new Date(),
        })
        .where(eq(runs.id, id));
    },

    // ─── Run phases ──────────────────────────────────────────────────────────

    async createPhase(input: CreatePhaseInput): Promise<RunPhaseRow> {
      const now = new Date();
      const [created] = await db
        .insert(runPhases)
        .values({
          id: input.id,
          runId: input.runId,
          phase: input.phase,
          phaseIdx: input.phaseIdx,
          status: input.status,
          flags: input.flags ?? [],
          injectionCount: 0,
          outputBytes: BigInt(0),
          startedAt: now,
        })
        .returning();
      if (!created) throw new Error("Phase insert returned no rows");
      return created;
    },

    async updatePhaseStatus(
      id: string,
      status: RunPhaseStatus,
      fields?: Partial<RunPhaseRow>
    ): Promise<void> {
      const updates: Partial<RunPhaseRow> = { status, ...fields };
      if (
        status === "completed" ||
        status === "failed" ||
        status === "skipped"
      ) {
        updates.endedAt = updates.endedAt ?? new Date();
      }
      await db.update(runPhases).set(updates).where(eq(runPhases.id, id));
    },

    async setPhaseSessionId(id: string, sessionId: string): Promise<void> {
      await db
        .update(runPhases)
        .set({ sessionId })
        .where(eq(runPhases.id, id));
    },

    async appendPhaseNarrator(id: string, text: string): Promise<void> {
      await db
        .update(runPhases)
        .set({ latestNarratorText: text, narratorUpdatedAt: new Date() })
        .where(eq(runPhases.id, id));
    },

    async setPhaseReport(id: string, report: Record<string, unknown>): Promise<void> {
      await db
        .update(runPhases)
        .set({ report })
        .where(eq(runPhases.id, id));
    },

    async incrementPhaseOutputBytes(
      id: string,
      bytes: number
    ): Promise<void> {
      // FIX-A11: atomic SQL increment — avoids read-then-update race
      await db
        .update(runPhases)
        .set({ outputBytes: sql`${runPhases.outputBytes} + ${BigInt(bytes)}` })
        .where(eq(runPhases.id, id));
    },

    async incrementInjectionCount(id: string): Promise<{ injectionCount: number } | null> {
      // FIX-A8: atomic check-and-increment — rejects if already at limit
      const result = await db
        .update(runPhases)
        .set({ injectionCount: sql`${runPhases.injectionCount} + 1` })
        .where(and(eq(runPhases.id, id), sql`${runPhases.injectionCount} < ${INJECT_MAX_PER_RUN}`))
        .returning({ injectionCount: runPhases.injectionCount });
      return result[0] ?? null; // null means limit already reached
    },

    async listPhasesByRun(runId: string): Promise<RunPhaseRow[]> {
      return db
        .select()
        .from(runPhases)
        .where(eq(runPhases.runId, runId))
        .orderBy(asc(runPhases.phaseIdx));
    },

    // ─── Questions ───────────────────────────────────────────────────────────

    async createQuestion(input: CreateQuestionInput): Promise<RunQuestionRow> {
      const [created] = await db
        .insert(runQuestions)
        .values({
          id: input.id,
          runId: input.runId,
          phaseId: input.phaseId,
          question: input.question,
          choices: input.choices ?? null,
          defaultChoice: input.defaultChoice ?? null,
          multiSelect: input.multiSelect ?? null,
          status: "open",
          askedAt: input.askedAt,
          expiresAt: input.expiresAt ?? null,
        })
        .returning();
      if (!created) throw new Error("Question insert returned no rows");
      return created;
    },

    async answerQuestion(
      id: string,
      answer: string
    ): Promise<{ status: "answered" | "already_answered" }> {
      // EC-F: idempotent — check status first
      const [existing] = await db
        .select({ status: runQuestions.status })
        .from(runQuestions)
        .where(eq(runQuestions.id, id))
        .limit(1);
      if (!existing) throw new Error(`Question ${id} not found`);
      if (existing.status === "answered") {
        return { status: "already_answered" };
      }
      // FIX-A12: sanitize answer — strip NUL bytes + lone surrogates before INSERT
      const sanitizedAnswer = answer
        .replace(/\x00/g, "")
        .replace(/[\uD800-\uDFFF]/g, "?");
      await db
        .update(runQuestions)
        .set({ status: "answered", answer: sanitizedAnswer, answeredAt: new Date() })
        .where(eq(runQuestions.id, id));
      return { status: "answered" };
    },

    async getQuestion(id: string): Promise<RunQuestionRow | null> {
      const [row] = await db
        .select()
        .from(runQuestions)
        .where(eq(runQuestions.id, id))
        .limit(1);
      return row ?? null;
    },

    async listOpenQuestions(runId: string): Promise<RunQuestionRow[]> {
      return db
        .select()
        .from(runQuestions)
        .where(and(eq(runQuestions.runId, runId), eq(runQuestions.status, "open")))
        .orderBy(asc(runQuestions.askedAt));
    },

    /**
     * Mark every open question for a run as `superseded`. Called when the run
     * transitions to a terminal state (cancelled / failed / completed) so the
     * dashboard stops rendering an interactive question card on a dead run.
     * Returns the number of questions superseded.
     */
    async cancelOpenQuestionsForRun(runId: string): Promise<number> {
      const result = await db
        .update(runQuestions)
        .set({ status: "superseded" })
        .where(
          and(
            eq(runQuestions.runId, runId),
            eq(runQuestions.status, "open"),
          ),
        )
        .returning({ id: runQuestions.id });
      return result.length;
    },

    /**
     * Expire questions whose expires_at has passed for the given run.
     * Returns the number of questions marked expired.
     * Called by the runner phase tick (3.B-11).
     */
    async expireOverdueQuestions(runId: string): Promise<number> {
      const now = new Date();
      const result = await db
        .update(runQuestions)
        .set({ status: "expired" })
        .where(
          and(
            eq(runQuestions.runId, runId),
            eq(runQuestions.status, "open"),
            sql`${runQuestions.expiresAt} IS NOT NULL AND ${runQuestions.expiresAt} < ${now}`
          )
        )
        .returning({ id: runQuestions.id });
      return result.length;
    },

    /**
     * #85: Atomically increment runs.cost_usd by delta.
     * Fire-and-forget safe — callers may void the return value.
     */
    async incrementRunCost(id: string, deltaUsd: number): Promise<void> {
      await db
        .update(runs)
        .set({
          costUsd: sql`${runs.costUsd} + ${deltaUsd}`,
          updatedAt: new Date(),
        })
        .where(eq(runs.id, id));
    },

    /**
     * CAS (compare-and-set) run status — atomically transitions status only if
     * the current status is one of `expectedStatuses`.
     *
     * Returns true when exactly 1 row was updated; false means the run has
     * already moved to a different state (e.g., runner completed it concurrently).
     *
     * Eliminates the TOCTOU race between API read-then-write and runner writes (HIGH #4).
     */
    async compareAndSetRunStatus(
      id: string,
      expectedStatuses: RunStatus[],
      newStatus: RunStatus
    ): Promise<boolean> {
      const result = await db
        .update(runs)
        .set({ status: newStatus, updatedAt: new Date() })
        .where(and(eq(runs.id, id), inArray(runs.status, expectedStatuses)))
        .returning({ id: runs.id });
      return result.length === 1;
    },

    // ─── Narration ───────────────────────────────────────────────────────────

    async appendNarration(input: AppendNarrationInput): Promise<RunNarrationRow> {
      const [created] = await db
        .insert(runNarration)
        .values({
          id: input.id ?? nanoid(),
          runId: input.runId,
          phaseId: input.phaseId ?? null,
          kind: input.kind,
          payload: input.payload,
          createdAt: new Date(),
        })
        .returning();
      if (!created) throw new Error("Narration insert returned no rows");
      return created;
    },

    async listNarrationFromSeq(
      runId: string,
      fromSeq: number,
      limit = 100
    ): Promise<RunNarrationRow[]> {
      return db
        .select()
        .from(runNarration)
        .where(
          and(
            eq(runNarration.runId, runId),
            gt(runNarration.seq, BigInt(fromSeq))
          )
        )
        .orderBy(asc(runNarration.seq))
        .limit(limit);
    },

    // ─── Security Events ─────────────────────────────────────────────────────

    /**
     * Record a security-relevant event for the audit log.
     * event_type: 'inject_submitted' | 'ship_gate_attempted' | 'role_deviation_detected' | 'override_accepted'
     * payload: optional context (truncated to safe size by callers).
     * Non-blocking best-effort — callers MUST NOT await for correctness; fire-and-forget.
     */
    async recordSecurityEvent(
      runId: string,
      eventType: "inject_submitted" | "ship_gate_attempted" | "role_deviation_detected" | "override_accepted" | "run_cancelled",
      payload?: Record<string, unknown>
    ): Promise<RunSecurityEventRow> {
      const [created] = await db
        .insert(runSecurityEvents)
        .values({
          id: nanoid(),
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        })
        .returning();
      if (!created) throw new Error("Security event insert returned no rows");
      return created;
    },
  };
}

export type RunsRepo = ReturnType<typeof createRunsRepo>;
