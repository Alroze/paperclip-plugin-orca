-- The role lane a worker was launched in (lane number within its purpose), when role lanes are set. Additive; never edit a shipped file.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS lane integer;
