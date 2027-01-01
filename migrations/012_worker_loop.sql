-- 0.19.0: check loop. JSON LoopSpec (plan phase, build rounds, checks command) of the worker that carries it; null = no loop.
ALTER TABLE plugin_orca_watch_2aaf425da1.worker ADD COLUMN IF NOT EXISTS loop text;
