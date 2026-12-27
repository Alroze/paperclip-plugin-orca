-- When the verdict hand-off for a review, QA or security worker's task was done (or ruled out); null = the minute job still
-- checks whether that task is done. Additive; never edit a shipped file.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS handoff_at timestamptz;
