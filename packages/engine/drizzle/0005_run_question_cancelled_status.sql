-- ============================================================
-- Migration: 0005_run_question_cancelled_status.sql
-- Feature:   orchestrate-tab Phase 2 red-team FIX-A7
-- Adds:      'cancelled' to run_questions.status CHECK constraint.
-- Rationale: When an elicitation signal aborts (e.g. on run cancel),
--            the pending question must be marked 'cancelled'. The
--            original CHECK only allowed: open|answered|expired|superseded.
-- Style:     sequential manual migration; reversible (see DOWN section)
-- ============================================================

-- ─── UP ──────────────────────────────────────────────────────────────────────

-- Drop the existing CHECK constraint on run_questions.status
-- (PostgreSQL names inline CHECK constraints as {table}_{column}_check)
ALTER TABLE run_questions
    DROP CONSTRAINT IF EXISTS run_questions_status_check;

-- Re-add with 'cancelled' added
ALTER TABLE run_questions
    ADD CONSTRAINT run_questions_status_check
    CHECK (status IN ('open', 'answered', 'expired', 'superseded', 'cancelled'));

-- ─── DOWN ────────────────────────────────────────────────────────────────────

-- To roll back: drop the updated constraint and restore the original
-- ALTER TABLE run_questions DROP CONSTRAINT IF EXISTS run_questions_status_check;
-- ALTER TABLE run_questions ADD CONSTRAINT run_questions_status_check
--     CHECK (status IN ('open', 'answered', 'expired', 'superseded'));
-- Note: any rows with status='cancelled' must be deleted before rollback.
