-- Immutable, project-scoped evidence imported from Evaluation Attempt v1.
-- The compound unique index makes retrying a JSONL upload safe.
CREATE TABLE IF NOT EXISTS "evaluation_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL,
  "attempt_id" text NOT NULL,
  "evaluation_id" text NOT NULL,
  "task_id" text NOT NULL,
  "task_set" text NOT NULL,
  "task_family" text,
  "label_source" text NOT NULL,
  "comparison_arm" text NOT NULL,
  "harness" text NOT NULL,
  "model_reported" text,
  "status" text NOT NULL,
  "verified" boolean NOT NULL,
  "gates_passed" boolean,
  "effective_cost_usd" double precision,
  "wall_clock_ms" integer,
  "emitted_at" text NOT NULL,
  "ingested_at" timestamp NOT NULL DEFAULT now(),
  "payload" jsonb NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "evaluation_attempts" ADD CONSTRAINT "evaluation_attempts_project_id_projects_id_fk"
 FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "evaluation_attempts_project_attempt_uniq"
  ON "evaluation_attempts" ("project_id", "attempt_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_attempts_project_evaluation_idx"
  ON "evaluation_attempts" ("project_id", "evaluation_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_attempts_project_arm_idx"
  ON "evaluation_attempts" ("project_id", "comparison_arm");
