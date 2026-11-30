-- Add skill_name column to spans table
ALTER TABLE spans ADD COLUMN IF NOT EXISTS skill_name TEXT;

-- Backfill spans.skill_name from attributes JSONB
UPDATE spans
   SET skill_name = attributes->>'skill.name'
 WHERE skill_name IS NULL AND attributes ? 'skill.name';

-- Backfill spans.agent_name fallback: use skill.name when agent.name is absent
UPDATE spans
   SET agent_name = attributes->>'skill.name'
 WHERE agent_name IS NULL AND attributes ? 'skill.name';

-- Backfill traces.skill_name: most-frequent skill.name across the trace's spans
UPDATE traces t
   SET skill_name = sub.skill_name
  FROM (
    SELECT trace_id, skill_name
      FROM (
        SELECT trace_id,
               attributes->>'skill.name' AS skill_name,
               COUNT(*) AS n,
               ROW_NUMBER() OVER (PARTITION BY trace_id ORDER BY COUNT(*) DESC) AS rn
          FROM spans
         WHERE attributes ? 'skill.name'
         GROUP BY trace_id, attributes->>'skill.name'
      ) ranked
     WHERE rn = 1
  ) sub
 WHERE t.trace_id = sub.trace_id AND t.skill_name IS NULL;

-- Backfill traces.agent_count: distinct COALESCE(agent_name, skill_name) per trace
UPDATE traces t
   SET agent_count = (
     SELECT COUNT(DISTINCT COALESCE(agent_name, skill_name))
       FROM spans s
      WHERE s.trace_id = t.trace_id AND COALESCE(agent_name, skill_name) IS NOT NULL
   )
 WHERE t.agent_count IS NULL OR t.agent_count = 0;
