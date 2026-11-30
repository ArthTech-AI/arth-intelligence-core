-- Migration 0007: add created_at index on run_security_events
-- Supports efficient time-range queries on the audit log (e.g. events in last N hours).

CREATE INDEX IF NOT EXISTS run_security_events_created_at_idx
  ON run_security_events(created_at);
