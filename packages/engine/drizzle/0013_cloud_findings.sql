-- Cloud findings: raw artifacts + structured parse for a cloud calibrate/planning run.
-- Additive — does not touch any Intelligence table.
CREATE TABLE IF NOT EXISTS "cloud_findings" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"kind" text NOT NULL,
	"artifacts" jsonb NOT NULL,
	"parsed" jsonb NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cloud_findings" ADD CONSTRAINT "cloud_findings_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_findings_run_uniq" ON "cloud_findings" ("run_id");
