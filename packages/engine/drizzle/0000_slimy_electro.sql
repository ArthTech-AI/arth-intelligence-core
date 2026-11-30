CREATE TABLE "agent_scores" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_name" text NOT NULL,
	"task_type" text NOT NULL,
	"project_id" text,
	"success_count" integer DEFAULT 0 NOT NULL,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"revert_count" integer DEFAULT 0 NOT NULL,
	"avg_cost_usd" double precision DEFAULT 0 NOT NULL,
	"avg_duration_secs" double precision DEFAULT 0 NOT NULL,
	"quality_score" double precision DEFAULT 0.5 NOT NULL,
	"gate_pass_rate" double precision DEFAULT 0 NOT NULL,
	"total_runs" integer DEFAULT 0 NOT NULL,
	"last_used" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"name" text NOT NULL,
	"model" text NOT NULL,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"cost" double precision DEFAULT 0 NOT NULL,
	"started_at" text NOT NULL,
	"ended_at" text
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"agent_id" text,
	"type" text NOT NULL,
	"data" text NOT NULL,
	"timestamp" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hook_scores" (
	"id" text PRIMARY KEY NOT NULL,
	"hook_name" text NOT NULL,
	"project_id" text,
	"sessions_present" integer DEFAULT 0 NOT NULL,
	"sessions_absent" integer DEFAULT 0 NOT NULL,
	"success_with_hook" integer DEFAULT 0 NOT NULL,
	"success_without_hook" integer DEFAULT 0 NOT NULL,
	"effectiveness_score" double precision DEFAULT 0 NOT NULL,
	"total_runs" integer DEFAULT 0 NOT NULL,
	"last_used" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "patterns" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text,
	"type" text NOT NULL,
	"trigger" text NOT NULL,
	"outcome" text NOT NULL,
	"confidence" double precision DEFAULT 0.5 NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"last_seen" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"path" text NOT NULL,
	"git_remote" text,
	"config" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_facets" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"project_id" text,
	"outcome" text NOT NULL,
	"session_type" text NOT NULL,
	"claude_helpfulness" text NOT NULL,
	"brief_summary" text,
	"underlying_goal" text,
	"primary_success" text,
	"goal_categories" text NOT NULL,
	"friction_counts" text NOT NULL,
	"satisfaction_counts" text,
	"ingested_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_insights" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text,
	"insight_type" text NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"metric" text NOT NULL,
	"confidence" double precision DEFAULT 0.5 NOT NULL,
	"data_points" integer DEFAULT 0 NOT NULL,
	"actionable" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"tool" text NOT NULL,
	"status" text NOT NULL,
	"pid" integer,
	"started_at" text NOT NULL,
	"ended_at" text,
	"total_cost" double precision DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "skill_scores" (
	"id" text PRIMARY KEY NOT NULL,
	"skill_name" text NOT NULL,
	"mode" text DEFAULT 'guided' NOT NULL,
	"task_type" text NOT NULL,
	"project_id" text,
	"success_count" integer DEFAULT 0 NOT NULL,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"quality_score" double precision DEFAULT 0.5 NOT NULL,
	"total_runs" integer DEFAULT 0 NOT NULL,
	"last_used" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spans" (
	"span_id" text PRIMARY KEY NOT NULL,
	"trace_id" text NOT NULL,
	"parent_span_id" text,
	"seq" serial NOT NULL,
	"name" text NOT NULL,
	"event_type" text,
	"agent_name" text,
	"agent_cost_tier" text,
	"task_subject" text,
	"duration_ms" integer,
	"start_ns" bigint,
	"end_ns" bigint,
	"attributes" jsonb,
	"status_code" text
);
--> statement-breakpoint
CREATE TABLE "tool_scores" (
	"id" text PRIMARY KEY NOT NULL,
	"tool" text NOT NULL,
	"task_type" text NOT NULL,
	"project_id" text,
	"success_count" integer DEFAULT 0 NOT NULL,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"revert_count" integer DEFAULT 0 NOT NULL,
	"avg_cost_usd" double precision DEFAULT 0 NOT NULL,
	"avg_duration_secs" double precision DEFAULT 0 NOT NULL,
	"quality_score" double precision DEFAULT 0.5 NOT NULL,
	"gate_pass_rate" double precision DEFAULT 0 NOT NULL,
	"total_runs" integer DEFAULT 0 NOT NULL,
	"last_used" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "traces" (
	"trace_id" text PRIMARY KEY NOT NULL,
	"session_id" text,
	"project_id" text,
	"user_id" text,
	"tool" text,
	"skill_name" text,
	"outcome" text,
	"outcome_source" text,
	"duration_ms" integer,
	"span_count" integer,
	"agent_count" integer,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"model" text,
	"cost_usd" double precision,
	"cost_source" text,
	"lines_added" integer,
	"lines_removed" integer,
	"commits_count" integer,
	"prs_count" integer,
	"prompts_total" integer,
	"last_span_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"attributes" jsonb
);
--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spans" ADD CONSTRAINT "spans_trace_id_traces_trace_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("trace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "spans_trace_idx" ON "spans" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "spans_name_idx" ON "spans" USING btree ("name");--> statement-breakpoint
CREATE INDEX "spans_start_ns_idx" ON "spans" USING btree ("start_ns");--> statement-breakpoint
CREATE INDEX "spans_parent_idx" ON "spans" USING btree ("parent_span_id");--> statement-breakpoint
CREATE INDEX "traces_project_idx" ON "traces" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "traces_started_at_idx" ON "traces" USING btree ("started_at");