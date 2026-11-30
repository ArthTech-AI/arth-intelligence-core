-- Codex seat rollouts do not contain billed USD; retain unknown as NULL.
ALTER TABLE sessions_v1 ALTER COLUMN total_cost DROP NOT NULL;
