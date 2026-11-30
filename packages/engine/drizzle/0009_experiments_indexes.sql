-- Migration 0009: partial indexes for experiments platform (#experiments-platform)
-- Three partial indexes to support experiment label queries, marker lookups,
-- and slash-command skill_name queries — all cheap (no table rewrites, idempotent).

CREATE INDEX IF NOT EXISTS traces_arth_experiment_idx
  ON traces ((attributes->>'arth.experiment'))
  WHERE attributes ? 'arth.experiment';

CREATE INDEX IF NOT EXISTS spans_arth_marker_idx
  ON spans ((attributes->>'arth.marker.label'))
  WHERE attributes ? 'arth.marker.label';

CREATE INDEX IF NOT EXISTS spans_skill_name_idx
  ON spans (skill_name) WHERE skill_name IS NOT NULL;
