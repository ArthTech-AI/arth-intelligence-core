-- ============================================================
-- Migration: 0003_orchestrate_runs.sql
-- Feature:   orchestrate-tab Phase 1 — runs schema
-- Adds:      runs, run_phases, run_questions, run_narration,
--            run_phase_anomalies, run_ask_arth_threads,
--            run_ask_arth_messages + sessions.run_id
-- Style:     sequential manual migration; reversible (see DOWN section)
-- ============================================================

-- ─── UP ──────────────────────────────────────────────────────────────────────

-- 1. runs — top-level orchestrate run (one per project at a time)
CREATE TABLE IF NOT EXISTS "runs" (
    "id"                    text PRIMARY KEY,
    "project_id"            text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    "goal"                  text NOT NULL CHECK (char_length(goal) <= 8000),
    "status"                text NOT NULL CHECK (status IN (
                                'queued','planning','running','paused',
                                'awaiting_user','awaiting_gate',
                                'completed','failed','cancelled'
                            )),
    "harness"               text NOT NULL DEFAULT 'claude-code',
    "current_phase_id"      text,                                        -- set after first phase insert
    "options"               jsonb NOT NULL DEFAULT '{}',
    "replanned_from"        text,                                        -- → runs.id (self-ref; no FK to avoid circular dep)
    "ship_gate_confirmed"   boolean NOT NULL DEFAULT false,
    "ship_gate_locked_at"   timestamp,                                   -- set during git push (EC-H)
    "cost_usd"              double precision NOT NULL DEFAULT 0,
    "idempotency_key"       text,                                        -- per-project double-click guard (EC-11)
    "started_at"            timestamp,
    "ended_at"              timestamp,
    "created_at"            timestamp NOT NULL,
    "updated_at"            timestamp NOT NULL
);

-- Standard composite query index
CREATE INDEX IF NOT EXISTS "runs_project_status_idx"
    ON "runs" (project_id, status);

-- Partial unique: at most one active run per project.
-- PREDICATE MUST MATCH the API check in POST /api/projects/:id/runs exactly (DA TOCTOU finding).
CREATE UNIQUE INDEX IF NOT EXISTS "runs_project_active_uniq"
    ON "runs" (project_id)
    WHERE status IN ('queued','planning','running','paused','awaiting_user','awaiting_gate');

-- Idempotency key uniqueness (when the key is supplied)
CREATE UNIQUE INDEX IF NOT EXISTS "runs_idempotency_key_uniq"
    ON "runs" (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 2. run_phases — one row per phase iteration (retries append new rows, DS-5)
CREATE TABLE IF NOT EXISTS "run_phases" (
    "id"                    text PRIMARY KEY,
    "run_id"                text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    "phase"                 text NOT NULL CHECK (phase IN ('planning','implement','qa','review_pr','ship')),
    "phase_idx"             integer NOT NULL,
    "status"                text NOT NULL CHECK (status IN (
                                'pending','running','awaiting_gate','awaiting_input',
                                'completed','failed','skipped'
                            )),
    "gate_type"             text CHECK (gate_type IN ('plan_approval','ship_confirmation')),
    "gate_state"            text CHECK (gate_state IN ('requested','approved','rejected')),
    "session_id"            text,                                        -- → sessions.id (nullable; set when SDK spawns)
    "flags"                 jsonb NOT NULL DEFAULT '[]',
    "started_at"            timestamp,
    "ended_at"              timestamp,
    "cost_usd"              double precision DEFAULT 0,
    "summary"               text,
    "latest_narrator_text"  text,                                        -- DS-2: denormalized for strip widget
    "narrator_updated_at"   timestamp,
    "injection_count"       integer NOT NULL DEFAULT 0,
    "output_bytes"          bigint NOT NULL DEFAULT 0
);

-- Prevents duplicate phase_idx per run under concurrent ingest
CREATE UNIQUE INDEX IF NOT EXISTS "run_phases_run_idx_uniq"
    ON "run_phases" (run_id, phase_idx);

-- Reverse lookup when session_id is known
CREATE INDEX IF NOT EXISTS "run_phases_session_idx"
    ON "run_phases" (session_id)
    WHERE session_id IS NOT NULL;

-- 3. run_questions — AskUserQuestion events from the SDK
CREATE TABLE IF NOT EXISTS "run_questions" (
    "id"                text PRIMARY KEY,
    "run_id"            text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    "phase_id"          text NOT NULL REFERENCES run_phases(id),
    "question"          text NOT NULL CHECK (char_length(question) <= 4000),
    "choices"           jsonb,
    "default_choice"    text,
    "status"            text NOT NULL CHECK (status IN ('open','answered','expired','superseded')),
    "answer"            text,                                            -- sanitized for NUL bytes / non-UTF-8 (DA)
    "asked_at"          timestamp NOT NULL,
    "answered_at"       timestamp,
    "expires_at"        timestamp
);

-- Fast lookup for EC-F idempotency check (open questions for a run)
CREATE INDEX IF NOT EXISTS "run_questions_run_status_idx"
    ON "run_questions" (run_id, status);

-- 4. run_narration — full audit trail of narration beats
--    DS-15: kind includes 'auxiliary' for extra-check agent findings
CREATE TABLE IF NOT EXISTS "run_narration" (
    "id"            text PRIMARY KEY,
    "run_id"        text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    "phase_id"      text REFERENCES run_phases(id),
    "kind"          text NOT NULL CHECK (kind IN (
                        'mode_line','ladder','escalation','narrator',
                        'system','error','inject_ack','resync_marker','auxiliary'
                    )),
    "payload"       jsonb NOT NULL,
    "seq"           bigserial,
    "created_at"    timestamp NOT NULL
);

-- Primary read path: ordered narration for a run
CREATE INDEX IF NOT EXISTS "run_narration_run_seq_idx"
    ON "run_narration" (run_id, seq);

-- 5. run_phase_anomalies — EC-G: project_id consistency monitor
--    Populated by an after-insert trigger on sessions when session.project_id
--    does not match runs.project_id for the linked run_id.
CREATE TABLE IF NOT EXISTS "run_phase_anomalies" (
    "id"                    text PRIMARY KEY,
    "run_id"                text NOT NULL,                               -- denormalized; no FK so rows survive run deletion
    "session_id"            text NOT NULL,
    "run_project_id"        text NOT NULL,
    "session_project_id"    text NOT NULL,
    "detected_at"           timestamp NOT NULL
);

-- 6. run_ask_arth_threads — DS-13: meta-agent Q&A thread container
CREATE TABLE IF NOT EXISTS "run_ask_arth_threads" (
    "id"            text PRIMARY KEY,
    "run_id"        text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    "created_at"    timestamp NOT NULL
);

CREATE INDEX IF NOT EXISTS "run_ask_arth_threads_run_idx"
    ON "run_ask_arth_threads" (run_id);

-- 7. run_ask_arth_messages — DS-13: individual messages in an ask-arth thread
CREATE TABLE IF NOT EXISTS "run_ask_arth_messages" (
    "id"            text PRIMARY KEY,
    "thread_id"     text NOT NULL REFERENCES run_ask_arth_threads(id) ON DELETE CASCADE,
    "role"          text NOT NULL CHECK (role IN ('user','assistant','system')),
    "content"       text NOT NULL,
    "tool_calls"    jsonb,
    "created_at"    timestamp NOT NULL
);

-- Primary read path: thread messages in chronological order
CREATE INDEX IF NOT EXISTS "run_ask_arth_messages_thread_created_idx"
    ON "run_ask_arth_messages" (thread_id, created_at);

-- ─── Sessions.run_id — additive column (Task 1.B-3) ─────────────────────────
-- Terminal Claude Code sessions leave this NULL (backward compat — run_id stays NULL).
-- SDK-spawned sessions stamp this via ARTH_RUN_ID env var + session-init parser.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS "run_id" text REFERENCES runs(id);

-- Partial index: only rows where the linkage is set (avoids index bloat for terminal sessions)
CREATE INDEX IF NOT EXISTS "sessions_run_idx"
    ON sessions (run_id)
    WHERE run_id IS NOT NULL;

-- ─── EC-G: after-insert trigger for project_id consistency (Task 1.B-4) ─────
-- Fires on every INSERT into sessions. If the session has a run_id and the
-- session's project_id does not match runs.project_id, writes a row to
-- run_phase_anomalies for later resolution. Kept minimal — no exception raised
-- (anomalies are advisory, not blocking).

CREATE OR REPLACE FUNCTION fn_check_session_run_project_id()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    v_run_project_id text;
BEGIN
    -- Only check if the new session has a run_id
    IF NEW.run_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT project_id INTO v_run_project_id
    FROM runs
    WHERE id = NEW.run_id;

    -- run not found is not an anomaly here (FK handles integrity)
    IF v_run_project_id IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.project_id IS DISTINCT FROM v_run_project_id THEN
        INSERT INTO run_phase_anomalies (
            id, run_id, session_id,
            run_project_id, session_project_id, detected_at
        ) VALUES (
            -- Use Postgres gen_random_uuid() for anomaly IDs (no ULID dep needed here)
            'anom_' || replace(gen_random_uuid()::text, '-', ''),
            NEW.run_id,
            NEW.id,
            v_run_project_id,
            NEW.project_id,
            NOW()
        );
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_check_session_run_project_id
    AFTER INSERT ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION fn_check_session_run_project_id();

-- ─── DOWN ─────────────────────────────────────────────────────────────────────
-- To roll back this migration, run the statements below in order.
-- They are NOT executed during forward migration — copy manually when needed.
--
-- DROP TRIGGER IF EXISTS trg_check_session_run_project_id ON sessions;
-- DROP FUNCTION IF EXISTS fn_check_session_run_project_id();
-- DROP INDEX IF EXISTS sessions_run_idx;
-- ALTER TABLE sessions DROP COLUMN IF EXISTS run_id;
-- DROP TABLE IF EXISTS run_ask_arth_messages;
-- DROP TABLE IF EXISTS run_ask_arth_threads;
-- DROP TABLE IF EXISTS run_phase_anomalies;
-- DROP TABLE IF EXISTS run_narration;
-- DROP TABLE IF EXISTS run_questions;
-- DROP TABLE IF EXISTS run_phases;
-- DROP TABLE IF EXISTS runs;
