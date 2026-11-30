-- Run Explorer: per-turn measured facts from Claude Code transcripts.
-- One row per (session_id, message_id); the last transcript line wins.
-- Additive and forward-only; idempotent (safe to apply repeatedly).
-- Cost, provider and routing reason are derived at read time, never stored.
-- cache_read_tok / cache_creation_tok are NULL when the usage field was missing (never 0); speed is
-- 'fast' | 'standard' | NULL (not recorded); usage_disagree is sticky once duplicate lines disagreed.
-- No FK on session_id: the session watcher may insert before sessions_v1 exists.
-- Owner approved this schema as "0014"; renumbered to 0018 because 0014-0017 were taken.
-- Production path: docker-entrypoint.sh runs `drizzle-kit push` (schema.ts is authoritative). This file is for
-- SQL-only deploys; the ALTERs below repair a turn_facts table created by an older shape of this migration
-- (CREATE TABLE IF NOT EXISTS alone would leave it unrepaired).
CREATE TABLE IF NOT EXISTS "turn_facts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"message_id" text NOT NULL,
	"request_id" text,
	"ts_first" timestamp with time zone NOT NULL,
	"ts_last" timestamp with time zone NOT NULL,
	"model" text NOT NULL,
	"is_sidechain" boolean DEFAULT false NOT NULL,
	"input_tok" bigint DEFAULT 0 NOT NULL,
	"cache_read_tok" bigint,
	"cache_creation_tok" bigint,
	"cache_write_5m_tok" bigint,
	"cache_write_1h_tok" bigint,
	"output_tok" bigint DEFAULT 0 NOT NULL,
	"speed" text,
	"usage_disagree" boolean DEFAULT false NOT NULL,
	"routing_line" text,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "turn_facts" ADD COLUMN IF NOT EXISTS "speed" text;
--> statement-breakpoint
ALTER TABLE "turn_facts" ADD COLUMN IF NOT EXISTS "usage_disagree" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "turn_facts" ADD COLUMN IF NOT EXISTS "routing_line" text;
--> statement-breakpoint
ALTER TABLE "turn_facts" ALTER COLUMN "cache_read_tok" DROP NOT NULL, ALTER COLUMN "cache_read_tok" DROP DEFAULT, ALTER COLUMN "cache_creation_tok" DROP NOT NULL, ALTER COLUMN "cache_creation_tok" DROP DEFAULT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "turn_facts_session_message_uniq" ON "turn_facts" ("session_id","message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "turn_facts_session_ts_idx" ON "turn_facts" ("session_id","ts_first");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "turn_facts_request_idx" ON "turn_facts" ("request_id") WHERE request_id IS NOT NULL;
-- Rollback (manual, data-destructive): DROP TABLE IF EXISTS "turn_facts";
