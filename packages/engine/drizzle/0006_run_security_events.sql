-- Migration 0006: run_security_events audit table
-- Records security-relevant events for audit trail (EC-A, EC-H, inject, confirm-ship, override).

CREATE TABLE IF NOT EXISTS run_security_events (
  id          text          PRIMARY KEY,
  run_id      text          NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_type  text          NOT NULL,  -- 'inject_submitted' | 'ship_gate_attempted' | 'role_deviation_detected' | 'override_accepted'
  payload     jsonb,
  created_at  timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS run_security_events_run_id_idx
  ON run_security_events(run_id);

CREATE INDEX IF NOT EXISTS run_security_events_event_type_idx
  ON run_security_events(event_type);
