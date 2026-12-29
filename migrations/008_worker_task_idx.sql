-- Indexes for the task page tab (0.11.0): a task's workers newest first, and the workers that review a task. Additive; never edit a shipped file.
CREATE INDEX IF NOT EXISTS worker_issue_idx
  ON plugin_orca_watch_2aaf425da1.worker (company_id, issue_id, launched_at DESC);
CREATE INDEX IF NOT EXISTS worker_reviews_issue_idx
  ON plugin_orca_watch_2aaf425da1.worker (company_id, reviews_issue_id) WHERE reviews_issue_id IS NOT NULL;
