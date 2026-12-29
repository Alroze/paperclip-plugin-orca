-- CEO capacity tools (0.13.0). Additive; never edit a shipped file.
-- capacity_overlay: the lanes and model caps the CEO tools set, one row per company. The host gives plugins no way to write their own
-- config, so the overlay is applied on top of the saved settings. base_hash is a hash of the saved lanes and caps it was made on: when the
-- board saves different lanes or caps, the overlay no longer matches and is ignored (the board wins). version is for compare-and-set writes.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.capacity_overlay (
  company_id uuid PRIMARY KEY,
  version integer NOT NULL,
  base_hash text NOT NULL,
  lanes text NOT NULL,
  max_concurrent text NOT NULL,
  updated_at timestamptz NOT NULL
);

-- capacity_change: one row per applied or refused capacity change (audit). previous holds the overlay (or saved config) before the change
-- so it can be reverted by hand.
CREATE TABLE IF NOT EXISTS plugin_orca_watch_2aaf425da1.capacity_change (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  at timestamptz NOT NULL,
  agent_id uuid NOT NULL,
  tool text NOT NULL,
  target text NOT NULL,
  issue_id uuid NOT NULL,
  issue_identifier text NOT NULL,
  old_value text NOT NULL,
  new_value text NOT NULL,
  reason text NOT NULL,
  previous text,
  commented boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS capacity_change_company_idx
  ON plugin_orca_watch_2aaf425da1.capacity_change (company_id, at DESC);
CREATE INDEX IF NOT EXISTS capacity_change_target_idx
  ON plugin_orca_watch_2aaf425da1.capacity_change (company_id, tool, target, at DESC);
