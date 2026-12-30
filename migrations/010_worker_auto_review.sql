-- A review to launch automatically when this implementation worker finishes (JSON {brief, verify}); null = none, or already
-- chained. Set by orca_worker_launch autoReview (0.14.0). Additive; never edit a shipped file.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS auto_review text;
