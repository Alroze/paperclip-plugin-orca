-- Launches refused for lack of room (every lane that may take the work is busy, or the daily limit is used), waiting for a lane.
-- One open waiter per task and purpose. judged is JSON (who did the work being judged, for independence); limited is comma-separated
-- provider ids. Additive; never edit a shipped file.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.lane_waiter (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  agent_id uuid NOT NULL,
  purpose text NOT NULL,
  data_class text NOT NULL CHECK (data_class IN ('code', 'sensitive')),
  reviews text,
  judged text,
  limited text,
  requested_agent text,
  requested_model text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  woken_at timestamptz,
  wake_count integer NOT NULL DEFAULT 0,
  closed_at timestamptz,
  close_reason text
);

CREATE UNIQUE INDEX IF NOT EXISTS lane_waiter_open_idx
  ON plugin_orca_watch_2aaf425da1.lane_waiter (company_id, issue_id, purpose) WHERE closed_at IS NULL;
