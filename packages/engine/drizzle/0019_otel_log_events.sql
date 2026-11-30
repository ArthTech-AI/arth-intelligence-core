-- Run Explorer: OTEL log events (api_request, api_error, api_retries_exhausted) for
-- per-turn latency, TTFT and error cause. Additive, forward-only, idempotent.
-- Only an allowlist of metadata attributes is stored: never prompts, responses, tool
-- inputs or user ids. `error` is the provider message truncated to 500 chars.
-- Dedupe key (session, event name, sequence, time, request id) uses COALESCE expressions (no NULLS NOT DISTINCT) so it works on any
-- PostgreSQL version, including customer-managed databases older than 15.
-- Numbered 0019 (0015-0018 are taken); the owner approved this schema as "0015".
CREATE TABLE IF NOT EXISTS "otel_log_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"session_id" text,
	"prompt_id" text,
	"request_id" text,
	"event_name" text NOT NULL,
	"event_seq" bigint,
	"ts" timestamp with time zone NOT NULL,
	"model" text,
	"status_code" integer,
	"duration_ms" bigint,
	"ttft_ms" bigint,
	"attempt" integer,
	"error" text,
	"attributes" jsonb NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "otel_log_events_dedupe_uniq" ON "otel_log_events" (COALESCE("session_id", ''),"event_name",COALESCE("event_seq", -1),"ts",COALESCE("request_id", ''));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "otel_log_events_session_ts_idx" ON "otel_log_events" ("session_id","ts");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "otel_log_events_request_idx" ON "otel_log_events" ("request_id") WHERE request_id IS NOT NULL;
-- Rollback (manual, data-destructive): DROP TABLE IF EXISTS "otel_log_events";
