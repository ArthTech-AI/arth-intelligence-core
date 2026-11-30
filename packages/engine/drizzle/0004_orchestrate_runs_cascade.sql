-- ============================================================
-- Migration: 0004_orchestrate_runs_cascade.sql
-- Feature:   orchestrate-tab Phase 1 red-team FIX-6
-- Adds:      ON DELETE CASCADE to run_questions.phase_id and
--            run_narration.phase_id foreign keys.
-- Rationale: Without cascade, deleting a run_phase row fails with a
--            FK violation if any run_questions or run_narration rows
--            reference it. The orchestrate runner needs to be able to
--            delete/replace phase rows (e.g. on replan or phase retry)
--            without manually clearing child tables first.
-- Style:     sequential manual migration; reversible (see DOWN section)
-- ============================================================
--
-- Workaround note: if the local DB still has the sessions_v1 table from
-- an earlier migration artifact, this migration is unaffected — it only
-- touches run_questions and run_narration which were added in 0003.
-- ============================================================

-- ─── UP ──────────────────────────────────────────────────────────────────────

-- PostgreSQL names inline REFERENCES constraints as {table}_{column}_fkey.
-- For tables created with CREATE TABLE ... "phase_id" text NOT NULL REFERENCES run_phases(id)
-- the auto-generated constraint name is run_questions_phase_id_fkey.

-- run_questions.phase_id → run_phases.id ON DELETE CASCADE
ALTER TABLE run_questions
    DROP CONSTRAINT IF EXISTS run_questions_phase_id_fkey;

ALTER TABLE run_questions
    ADD CONSTRAINT run_questions_phase_id_fkey
    FOREIGN KEY (phase_id)
    REFERENCES run_phases(id)
    ON DELETE CASCADE;

-- run_narration.phase_id → run_phases.id ON DELETE CASCADE
ALTER TABLE run_narration
    DROP CONSTRAINT IF EXISTS run_narration_phase_id_fkey;

ALTER TABLE run_narration
    ADD CONSTRAINT run_narration_phase_id_fkey
    FOREIGN KEY (phase_id)
    REFERENCES run_phases(id)
    ON DELETE CASCADE;

-- ─── DOWN ─────────────────────────────────────────────────────────────────────
-- To roll back this migration, run the statements below in order.
-- They are NOT executed during forward migration — copy manually when needed.
--
-- ALTER TABLE run_narration
--     DROP CONSTRAINT IF EXISTS run_narration_phase_id_fkey;
-- ALTER TABLE run_narration
--     ADD CONSTRAINT run_narration_phase_id_fkey
--     FOREIGN KEY (phase_id)
--     REFERENCES run_phases(id);
--
-- ALTER TABLE run_questions
--     DROP CONSTRAINT IF EXISTS run_questions_phase_id_fkey;
-- ALTER TABLE run_questions
--     ADD CONSTRAINT run_questions_phase_id_fkey
--     FOREIGN KEY (phase_id)
--     REFERENCES run_phases(id);
