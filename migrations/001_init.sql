-- Orca bridge plugin schema. Fully qualified names only; additive and idempotent. Never edit a shipped file.
-- Every row is company scoped and every query filters by company_id. tests/namespace.test.ts checks this file names the derived schema.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.watch (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  agent_id uuid NOT NULL,
  run_id uuid,
  kind text NOT NULL CHECK (kind IN ('session', 'worktree')),
  session_id text,
  worktree text,
  target text NOT NULL,
  verify text NOT NULL,
  created_at timestamptz NOT NULL,
  last_state text,
  last_seen_at timestamptz,
  miss_count integer NOT NULL DEFAULT 0,
  not_working_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished', 'expired', 'removed')),
  finished_at timestamptz,
  outcome text
);

CREATE UNIQUE INDEX IF NOT EXISTS watch_active_target_idx
  ON plugin_orca_watch_2aaf425da1.watch (company_id, issue_id, target) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS watch_active_idx
  ON plugin_orca_watch_2aaf425da1.watch (status, created_at);
