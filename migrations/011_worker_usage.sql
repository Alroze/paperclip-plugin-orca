CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.worker_usage (
  company_id uuid NOT NULL,
  worker_id uuid NOT NULL,
  hour timestamptz NOT NULL,
  model text NOT NULL,
  source text NOT NULL,
  billing text NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  cached_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cost_cents numeric(24,7) NOT NULL DEFAULT 0,
  estimated boolean NOT NULL DEFAULT false,
  unpriced integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, worker_id, hour, model)
);

CREATE INDEX IF NOT EXISTS worker_usage_hour_idx ON plugin_orca_watch_2aaf425da1.worker_usage (company_id, hour);
