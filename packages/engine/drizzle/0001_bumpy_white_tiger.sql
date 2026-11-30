CREATE TABLE "metrics" (
	"id" text PRIMARY KEY NOT NULL,
	"metric_name" text NOT NULL,
	"unit" text,
	"value_double" double precision,
	"value_int" bigint,
	"time_unix_nano" bigint NOT NULL,
	"start_time_unix_nano" bigint,
	"service_name" text,
	"trace_id_attr" text,
	"session_id_attr" text,
	"model" text,
	"attributes" jsonb NOT NULL,
	"attributes_hash" text NOT NULL,
	"ingested_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"project_id" text,
	"segment_idx" integer NOT NULL,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"last_activity_at" timestamp NOT NULL,
	"boundary_reason" text NOT NULL,
	"span_count" integer DEFAULT 0 NOT NULL,
	"trace_ids_csv" text,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"dominant_skill" text,
	"manual_override" integer DEFAULT 0 NOT NULL,
	"segmentation_source" text DEFAULT 'live' NOT NULL,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
DROP INDEX "spans_trace_idx";--> statement-breakpoint
DROP INDEX "spans_name_idx";--> statement-breakpoint
DROP INDEX "spans_start_ns_idx";--> statement-breakpoint
DROP INDEX "spans_parent_idx";--> statement-breakpoint
DROP INDEX "traces_project_idx";--> statement-breakpoint
DROP INDEX "traces_started_at_idx";--> statement-breakpoint
ALTER TABLE "traces" ALTER COLUMN "last_span_at" SET DATA TYPE timestamp;--> statement-breakpoint
ALTER TABLE "traces" ALTER COLUMN "started_at" SET DATA TYPE timestamp;--> statement-breakpoint
ALTER TABLE "traces" ALTER COLUMN "ended_at" SET DATA TYPE timestamp;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "error_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "prompts_skill" integer;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "prompts_freeform" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "metrics_dedup_idx" ON "metrics" USING btree ("metric_name","time_unix_nano","attributes_hash");--> statement-breakpoint
CREATE INDEX "metrics_time_idx" ON "metrics" USING btree ("time_unix_nano");--> statement-breakpoint
CREATE INDEX "metrics_trace_attr_idx" ON "metrics" USING btree ("trace_id_attr") WHERE trace_id_attr IS NOT NULL;--> statement-breakpoint
CREATE INDEX "metrics_service_time_idx" ON "metrics" USING btree ("service_name","time_unix_nano");--> statement-breakpoint
CREATE UNIQUE INDEX "ssegs_session_idx" ON "session_segments" USING btree ("session_id","segment_idx");--> statement-breakpoint
CREATE UNIQUE INDEX "ssegs_session_open_idx" ON "session_segments" USING btree ("session_id") WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX "ssegs_started_idx" ON "session_segments" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "ssegs_manual_idx" ON "session_segments" USING btree ("session_id") WHERE manual_override = 1;--> statement-breakpoint
CREATE INDEX "spans_trace_id_idx" ON "spans" USING btree ("trace_id");--> statement-breakpoint
ALTER TABLE "spans" DROP COLUMN "status_code";