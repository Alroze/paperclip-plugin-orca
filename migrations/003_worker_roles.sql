-- What a worker was launched for, its provider, and which worker's output it reviews. Additive; never edit a shipped file.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS purpose text;
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS provider text;
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS reviews_worker_id uuid;
