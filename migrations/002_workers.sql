-- Workers (launched or watched Orca sessions) and worktrees. Additive; never edit a shipped file.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.worker (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  agent_id uuid NOT NULL,
  run_id uuid,
  source text NOT NULL CHECK (source IN ('launched', 'watched')),
  agent_kind text,
  model text,
  rule text,
  data_class text,
  worktree text,
  repo text,
  terminal_handle text,
  session_id text,
  watch_id uuid,
  launched_at timestamptz NOT NULL,
  collected_at timestamptz,
  fired_at timestamptz,
  miss_count integer NOT NULL DEFAULT 0,
  closing_at timestamptz,
  closed_at timestamptz,
  close_reason text
);

CREATE INDEX IF NOT EXISTS worker_open_idx
  ON plugin_orca_watch_2aaf425da1.worker (company_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.worktree (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  agent_id uuid NOT NULL,
  repo text,
  name text,
  path text NOT NULL,
  created_by_plugin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  next_check_at timestamptz,
  removing_at timestamptz,
  removed_at timestamptz,
  remove_reason text
);

CREATE UNIQUE INDEX IF NOT EXISTS worktree_open_path_idx
  ON plugin_orca_watch_2aaf425da1.worktree (company_id, path) WHERE removed_at IS NULL;
