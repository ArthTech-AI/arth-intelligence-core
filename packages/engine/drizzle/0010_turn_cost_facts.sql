-- ============================================================
-- Migration: 0010_turn_cost_facts.sql
-- Feature:   cost-attribution-provenance (CAP) — Phase 3
-- Adds:      turn_cost_facts fact table (grain = span_id)
--            + all 9 query indexes
--            + idempotent best-effort backfill from spans.attributes JSONB
-- Style:     hand-authored sequential migration; idempotent (IF NOT EXISTS);
--            forward-only (no DOWN section — historical rows stay unattributed)
-- Notes:
--   • Dispatch spans excluded by primitive_type = 'tool_use_dispatch' only.
--     Genuine zero-cost primitives are persisted with cost_source='zero' (EC-4).
--   • Backfill copies surviving spans.attributes JSONB fields into facts with
--     owner=NULL, owner_bucket='?', registry_version=NULL (EC-6, forward-only).
--   • Two separate cache token columns (cache_write_tok, cache_read_tok) because
--     cache_creation and cache_read_input have different $/M rates (DA#4).
--   • bigint columns store tokens/nanoseconds; cost_usd is double precision.
-- ============================================================

-- ─── UP ──────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS turn_cost_facts (
  -- Surrogate BIGSERIAL PK; span_id carries the business dedup key
  id                      bigserial           PRIMARY KEY,
  -- Grain key: one fact row per span (UNIQUE enforced below)
  span_id                 text                NOT NULL,
  trace_id                text                NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
  session_id              text,
  project_id              text,
  -- Primitive classification
  primitive_type          text,               -- skill | agent | tool | workflow | turn | tool_use_dispatch
  primitive_qualified_name text,             -- e.g. 'prime:autopilot'
  primitive_namespace     text,              -- e.g. 'prime'
  parent_primitive_id     text,              -- nearest Agent/Task ancestor span_id (DA#1 self-join)
  -- Owner attribution
  owner                   text,              -- NULL until classifier runs
  owner_bucket            text        NOT NULL DEFAULT '?',  -- TK | CC | 3P | UC | ?
  registry_version        integer,           -- vendored registry_version at classify time
  -- Model + cost (per-turn, un-collapsed from traces.model COALESCE — core CAP fix)
  model                   text,
  model_tier              text,              -- opus | sonnet | haiku | codex-1 | gemini-* | custom
  -- Token columns (two separate cache cols — different $/M rates, DA#4)
  input_tok               bigint      DEFAULT 0,
  output_tok              bigint      DEFAULT 0,
  cache_write_tok         bigint      DEFAULT 0,  -- cache_creation_input_tokens rate
  cache_read_tok          bigint      DEFAULT 0,  -- cache_read_input_tokens rate
  cost_usd                double precision,
  cost_source             text,              -- split_static | native_exact | zero | hook_inferred | expected_but_missing
  start_unix_ns           bigint,
  classified_at           timestamptz,       -- NULL until classify-owner.ts runs (DA#2 gate)
  created_at              timestamptz NOT NULL DEFAULT now()
);

-- UNIQUE on span_id — grain constraint + upsert target for re-ingest (DA#3)
CREATE UNIQUE INDEX IF NOT EXISTS tcf_span_id_uniq
  ON turn_cost_facts (span_id);

-- Single-column lookup indexes
CREATE INDEX IF NOT EXISTS tcf_trace_idx
  ON turn_cost_facts (trace_id);

CREATE INDEX IF NOT EXISTS tcf_session_idx
  ON turn_cost_facts (session_id);

CREATE INDEX IF NOT EXISTS tcf_owner_bucket_idx
  ON turn_cost_facts (owner_bucket);

CREATE INDEX IF NOT EXISTS tcf_primitive_type_name_idx
  ON turn_cost_facts (primitive_type, primitive_qualified_name);

CREATE INDEX IF NOT EXISTS tcf_parent_primitive_idx
  ON turn_cost_facts (parent_primitive_id);

CREATE INDEX IF NOT EXISTS tcf_project_idx
  ON turn_cost_facts (project_id);

CREATE INDEX IF NOT EXISTS tcf_model_tier_idx
  ON turn_cost_facts (model_tier);

-- Composite: primary cross-tab query (session × owner × model) — EC-10
CREATE INDEX IF NOT EXISTS tcf_session_owner_model_idx
  ON turn_cost_facts (session_id, owner_bucket, model_tier);

-- ─── ADDITIVE COLUMN: classified_at (added in Phase 3 task 2) ────────────────
-- Idempotent ALTER TABLE for deployments where 0010 already ran without this column.
-- Must run BEFORE the backfill INSERT so the backfill can populate classified_at.
ALTER TABLE turn_cost_facts
  ADD COLUMN IF NOT EXISTS classified_at timestamptz;

-- Partial index: fast lookup of unclassified rows for the enrichment job (DA#2)
CREATE INDEX IF NOT EXISTS tcf_classified_at_idx
  ON turn_cost_facts (classified_at)
  WHERE classified_at IS NULL;

-- ─── BEST-EFFORT BACKFILL ─────────────────────────────────────────────────────
-- Forward-only, idempotent. Copies surviving spans.attributes JSONB fields into
-- fact rows for spans that:
--   • have a cost.usd attribute in their JSONB (the per-turn cost field
--     written by jsonl-mapper.ts:466-471), AND
--   • are NOT dispatch spans (primitive_type exclusion by name prefix 'tool_use_dispatch').
-- Genuine zero-cost spans (cost.usd = '0' or '0.0') ARE included — persisted
-- with cost_source='zero' so they appear in counts (EC-4).
-- Historical rows honestly unattributed: owner=NULL, owner_bucket='?',
-- registry_version=NULL (EC-6).
-- ON CONFLICT DO NOTHING: safe to re-run; classify-owner.ts will upsert-update
-- later (DA#3). Uses INSERT ... SELECT so it is one statement, set-based, no cursor.

INSERT INTO turn_cost_facts (
  span_id,
  trace_id,
  session_id,
  project_id,
  primitive_type,
  primitive_qualified_name,
  primitive_namespace,
  parent_primitive_id,
  owner,
  owner_bucket,
  registry_version,
  model,
  model_tier,
  input_tok,
  output_tok,
  cache_write_tok,
  cache_read_tok,
  cost_usd,
  cost_source,
  start_unix_ns,
  classified_at
)
SELECT
  s.span_id,
  s.trace_id,
  t.session_id,
  t.project_id,
  -- primitive_type: read from attributes if present, else classify as 'turn' fallback
  COALESCE(s.attributes->>'primitive.type', 'turn')                     AS primitive_type,
  s.attributes->>'primitive.qualified_name'                             AS primitive_qualified_name,
  s.attributes->>'primitive.namespace'                                  AS primitive_namespace,
  -- parent_primitive_id: left NULL in backfill; classify-owner.ts resolves via self-join (DA#1)
  NULL::text                                                            AS parent_primitive_id,
  -- Owner: NULL for all historical rows (forward-only, EC-6)
  NULL::text                                                            AS owner,
  '?'                                                                   AS owner_bucket,
  NULL::integer                                                         AS registry_version,
  -- Model from span attributes (the per-turn value, before traces.model COALESCE collapse)
  s.attributes->>'model'                                                AS model,
  -- model_tier: map known model name substrings; default NULL when absent
  CASE
    WHEN lower(s.attributes->>'model') LIKE '%opus%'   THEN 'opus'
    WHEN lower(s.attributes->>'model') LIKE '%haiku%'  THEN 'haiku'
    WHEN lower(s.attributes->>'model') LIKE '%sonnet%' THEN 'sonnet'
    WHEN s.attributes->>'model' IS NOT NULL             THEN 'sonnet'  -- unknown → conservative default
    ELSE NULL
  END                                                                   AS model_tier,
  -- Tokens from JSONB (jsonl-mapper.ts:466-471 writes these keys)
  COALESCE((s.attributes->>'input_tokens')::bigint, 0)                 AS input_tok,
  COALESCE((s.attributes->>'output_tokens')::bigint, 0)                AS output_tok,
  COALESCE((s.attributes->>'cache_creation_input_tokens')::bigint, 0)  AS cache_write_tok,
  COALESCE((s.attributes->>'cache_read_input_tokens')::bigint, 0)      AS cache_read_tok,
  -- cost_usd: cast the JSONB text to double precision.
  -- The regex guard in the WHERE clause ensures only numeric strings reach here;
  -- the cast cannot throw on the filtered rows.
  (s.attributes->>'cost.usd')::double precision                        AS cost_usd,
  -- cost_source: zero-cost primitives get 'zero'; others get 'split_static' (EC-4)
  CASE
    WHEN (s.attributes->>'cost.usd')::double precision = 0 THEN 'zero'
    ELSE 'split_static'
  END                                                                   AS cost_source,
  s.start_ns                                                            AS start_unix_ns,
  -- classified_at: stamp now() so backfill rows appear as classified='?' (Unattributed).
  -- SC-7 / EC-6: these rows ARE classified — as '?' (unknown/historical); owner stays NULL.
  -- Without this stamp, `classified_at IS NOT NULL` dashboard filters exclude all
  -- historical sessions entirely, violating SC-7 (the '?' bucket must appear in totals).
  now()                                                                 AS classified_at
FROM spans s
JOIN traces t ON t.trace_id = s.trace_id
WHERE
  -- Only spans that have the per-turn cost attribute written by the JSONL mapper
  s.attributes ? 'cost.usd'
  -- Guard: only attempt the ::double precision cast when cost.usd is a numeric
  -- literal.  Non-numeric values ("", "Infinity", "undefined", stringified objects,
  -- "NaN") would cause the cast to THROW and abort the entire INSERT block.
  -- Rows with non-numeric cost.usd are safely skipped — the classify-owner.ts
  -- enrichment job will handle them live when spans arrive (DA#3 upsert).
  AND s.attributes->>'cost.usd' ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
  -- Exclude dispatch spans by type, NOT by zero-cost (EC-4 + DA#4)
  AND COALESCE(s.attributes->>'primitive.type', 'turn') != 'tool_use_dispatch'
ON CONFLICT (span_id) DO NOTHING;
