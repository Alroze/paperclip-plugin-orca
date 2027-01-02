-- 0.24.0: signed reviews bound to the commit. Additive; never edit a shipped file.
-- review_launch: the worktree HEAD when a review, QA or security worker was launched.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.review_launch (
  worker_id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  sha text NOT NULL,
  clean boolean NOT NULL,
  at timestamptz NOT NULL
);
-- review_attestation: one signed record per judging worker whose commit matched at launch, at finish and in its report.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.review_attestation (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  worker_id uuid NOT NULL UNIQUE,
  purpose text NOT NULL,
  verdict text NOT NULL,
  sha text NOT NULL,
  base text,
  payload text NOT NULL,
  signature text NOT NULL,
  key_id text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS review_attestation_task_sha ON plugin_orca_watch_2aaf425da1.review_attestation (company_id, issue_id, sha);
-- signing_key: the plugin's Ed25519 key, created on first use.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.signing_key (
  key_id text PRIMARY KEY,
  public_pem text NOT NULL,
  private_pem text NOT NULL,
  created_at timestamptz NOT NULL
);
