-- ============================================================
-- Migration: 0011_turn_cost_facts_owner_source.sql
-- Feature:   attribution-method marker (UX honesty — correlated ≠ precise ownership)
-- Adds:      owner_source TEXT nullable column to turn_cost_facts
-- Style:     hand-authored sequential migration; idempotent (IF NOT EXISTS);
--            forward-only (no DOWN section — historical rows stay NULL)
-- Values:
--   'attr'       — Tier-1: span primitive.owner attribute (authoritative)
--   'registry'   — Tier-2: registry lookup (skill_name / agent_name)
--   'cc_builtin' — Tier-3: static CC allow-list or PascalCase heuristic
--   'heuristic'  — Tier-4: user-prompt event-type heuristic (UC)
--   'correlated' — Tier-3.5: active-skill inheritance (#132 organic attribution)
--   'direct'     — Tier-4.5: genuine model turn with cost, no other signal (DC bucket)
--   'namespace'  — Tier-3.4: plugin-namespaced third-party skill (#135, e.g. gstack:foo → 3P)
--   NULL         — owner_bucket='?' (unresolved / historical backfill rows)
-- ============================================================

-- ─── UP ──────────────────────────────────────────────────────────────────────

ALTER TABLE turn_cost_facts
  ADD COLUMN IF NOT EXISTS owner_source TEXT;

-- Partial index: fast lookup of correlated rows (dashboard "via active skill" split)
CREATE INDEX IF NOT EXISTS tcf_owner_source_correlated_idx
  ON turn_cost_facts (session_id, owner_bucket)
  WHERE owner_source = 'correlated';
