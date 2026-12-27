-- The task whose work a review, QA or security worker judges, when it is not the worker's own task. When the worker's task is
-- marked done, the plugin wakes the judged task's assignee (verdict hand-off, 0.9.0). Additive; never edit a shipped file.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS reviews_issue_id uuid;
