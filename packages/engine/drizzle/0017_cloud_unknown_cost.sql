-- Unknown billed cost remains NULL for native Codex cloud runs.
-- Existing measured and legacy numeric values are retained verbatim.
ALTER TABLE runs ALTER COLUMN cost_usd DROP NOT NULL;
-- Rollback must preserve unknown evidence: export/archive affected runs before
-- restoring NOT NULL. Do not coerce unknown costs to measured zero.
