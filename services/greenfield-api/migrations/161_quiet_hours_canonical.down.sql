-- Rollback for 161_quiet_hours_canonical: restore Store A as a readable
-- copy of the canonical window (best effort — the canonical values from
-- push_notification_preferences are written back into
-- notification_preferences.quiet_hours for every actor that has a push
-- preferences row), and restore schema version 160. Store B itself is
-- untouched: push delivery keeps honouring it either way.

UPDATE notification_preferences np
SET quiet_hours = jsonb_build_object(
      'enabled', pp.quiet_hours_enabled,
      'start', pp.quiet_hours_start,
      'end', pp.quiet_hours_end,
      'timezone', pp.timezone)
FROM push_notification_preferences pp
WHERE pp.actor_id = np.actor_id;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '160')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
