-- Notification trigger rules (automations): a small rules engine.
--
-- notification_rules holds one row per rule (key, human name/description,
-- enabled flag, config JSONB). notification_rule_fires is the audit log of
-- each nudge actually enqueued. The worker sweep enqueues push_deliveries
-- rows for qualifying accounts; delivery itself still runs through
-- runPushPass, so preferences and quiet hours are enforced at dispatch time.
-- Additive only. First rule seeded below: no_profile_picture.

CREATE TABLE notification_rules (
  key TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9_]+$'),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification_rule_fires (
  id TEXT PRIMARY KEY,
  rule_key TEXT NOT NULL REFERENCES notification_rules(key),
  account_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  channel TEXT NOT NULL CHECK (channel IN ('web', 'apns', 'both')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  deep_link TEXT CHECK (deep_link IS NULL OR (char_length(deep_link) BETWEEN 1 AND 500 AND deep_link LIKE 'modula://%')),
  delivery_id TEXT NOT NULL,
  fired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- delivery_id intentionally has no FK to push_deliveries: delivery rows are
-- pruned by tests and cleanup, and a fire is the audit of the enqueue
-- decision, not of the delivery row's lifetime.
CREATE INDEX notification_rule_fires_rule_account_idx ON notification_rule_fires (rule_key, account_id, fired_at DESC);
CREATE INDEX notification_rule_fires_actor_idx ON notification_rule_fires (actor_id, fired_at DESC);
-- Same-day dedup backstop for the sweep (the 7-day cooldown is enforced in
-- code; this only guards against two sweeps racing on the same day).
CREATE UNIQUE INDEX notification_rule_fires_daily_uidx ON notification_rule_fires (rule_key, actor_id, ((fired_at AT TIME ZONE 'UTC')::date));

GRANT SELECT, INSERT, UPDATE ON notification_rules, notification_rule_fires TO modula_api, modula_worker;
GRANT SELECT ON notification_rules, notification_rule_fires TO modula_backup;

-- First rule: nudge accounts with no profile picture yet.
INSERT INTO notification_rules (key, name, description, enabled, config)
VALUES (
  'no_profile_picture',
  'No profile picture',
  'Nudge accounts that have no profile picture yet, so people can recognise them.',
  TRUE,
  '{"cooldownDays": 7, "maxFires": 3}'::jsonb
);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '120')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
