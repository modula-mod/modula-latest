-- Rollback for 169_focus_quiet_manual_and_presence: drop the Focus /
-- manual-Quiet-Hours columns and restore schema version 168. The
-- scheduled Quiet Hours window and all presence rows are untouched.

ALTER TABLE push_notification_preferences
  DROP COLUMN quiet_hours_manual_until,
  DROP COLUMN quiet_hours_manual_active;

ALTER TABLE greenfield_actor_presence
  DROP COLUMN focus_idle_pinned,
  DROP COLUMN focus_masked;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '168')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
