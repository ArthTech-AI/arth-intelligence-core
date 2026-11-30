CREATE TABLE IF NOT EXISTS "evaluation_outcomes" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "attempt_id" text NOT NULL,
  "outcome" text NOT NULL,
  "evidence_url" text,
  "evidence_sha" text,
  "observed_at" text NOT NULL,
  "attested_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "evaluation_outcomes_project_attempt_uniq"
  ON "evaluation_outcomes" ("project_id", "attempt_id");
CREATE INDEX IF NOT EXISTS "evaluation_outcomes_project_outcome_idx"
  ON "evaluation_outcomes" ("project_id", "outcome");
