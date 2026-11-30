-- Migration 0008: add report jsonb column to run_phases (#91)
-- Stores PhaseReport artifact summary (files written/read, bash count, agents spawned,
-- plan summary, test counts, PR URL, branch, commit count).
ALTER TABLE run_phases ADD COLUMN IF NOT EXISTS report jsonb;
