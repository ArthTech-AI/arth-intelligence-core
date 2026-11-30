-- 0012 — Backfill: single-source skill_name (companion to the persist.ts forward fix).
--
-- DATA migration (NOT applied by `drizzle-kit push` — apply manually with psql,
-- same as the other 000x backfill files):
--   docker exec -i <db> psql -U arth -d arth_engine -f 0012_backfill_skill_single_source.sql
--
-- Context: spans.skill_name / traces.skill_name were added in 0002 but the INSERT
-- path never maintained them, so every span ingested since is NULL even though the
-- raw 'skill.name' attribute survives in the attributes JSONB. persist.ts now writes
-- the column forward; this heals history. Idempotent + NULL-only — never overwrites
-- a span's own resolved skill.

BEGIN;

-- 1) spans.skill_name from the raw attribute, canonicalised to the single bare form
--    (strip namespace/derivation prefix "ns:name" → "name"; drop the 'freeform' sentinel
--    so naked turns stay naked). Mirrors @arth/shared canonicalSkillName().
UPDATE spans
   SET skill_name = NULLIF(regexp_replace(attributes->>'skill.name', '^.*:', ''), 'freeform')
 WHERE skill_name IS NULL
   AND attributes ? 'skill.name'
   AND NULLIF(regexp_replace(attributes->>'skill.name', '^.*:', ''), 'freeform') IS NOT NULL;

-- 2) Orphan-span inheritance: spans still NULL (AssistantMessage, UserAnswer,
--    sub-agent spans) inherit the nearest-PRECEDING skill within the same session.
--    Mirrors classify-owner findActiveOwner — preceding-only, never a forward leak.
UPDATE spans tgt
   SET skill_name = src.inherited
  FROM (
    SELECT s.span_id,
           (SELECT s2.skill_name
              FROM spans s2
              JOIN traces t2 ON t2.trace_id = s2.trace_id
             WHERE t2.session_id = t.session_id
               AND s2.skill_name IS NOT NULL
               AND s2.start_ns <= s.start_ns
             ORDER BY s2.start_ns DESC
             LIMIT 1) AS inherited
      FROM spans s
      JOIN traces t ON t.trace_id = s.trace_id
     WHERE s.skill_name IS NULL
       AND s.start_ns IS NOT NULL
       AND t.session_id IS NOT NULL
  ) src
 WHERE tgt.span_id = src.span_id
   AND tgt.skill_name IS NULL
   AND src.inherited IS NOT NULL;

-- 3) traces.skill_name = most-frequent span skill_name (now that spans are populated).
UPDATE traces t
   SET skill_name = sub.skill_name
  FROM (
    SELECT trace_id, skill_name FROM (
      SELECT trace_id, skill_name, COUNT(*) AS n,
             ROW_NUMBER() OVER (PARTITION BY trace_id ORDER BY COUNT(*) DESC) AS rn
        FROM spans
       WHERE skill_name IS NOT NULL
       GROUP BY trace_id, skill_name
    ) ranked WHERE rn = 1
  ) sub
 WHERE t.trace_id = sub.trace_id AND t.skill_name IS NULL;

-- 4) project_id normalisation: collapse full-path project ids to basename so one repo
--    is not split into two projects ('/home/dev/acme-app' → 'acme-app').
UPDATE traces
   SET project_id = regexp_replace(rtrim(project_id, '/'), '^.*/', '')
 WHERE project_id LIKE '%/%';

-- 5) Reset cost classification for affected sessions so attribution recomputes with the
--    now-populated skills. Re-run the reclassify pass after this (scripts/reclassify-skill-costs.ts)
--    since the engine only classifies spans at ingest, not retroactively.
UPDATE turn_cost_facts
   SET classified_at = NULL
 WHERE session_id IN (
   SELECT DISTINCT t.session_id
     FROM spans s JOIN traces t ON t.trace_id = s.trace_id
    WHERE s.skill_name IS NOT NULL AND t.session_id IS NOT NULL
 );

COMMIT;
