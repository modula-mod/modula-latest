-- 207 down: drop the notification tray. Cleared and snoozed rows
-- return to the ordinary list, which is what the columns held back.
DROP FUNCTION public.greenfield_purge_notification_tray(text);
DROP TABLE IF EXISTS notification_tray_preferences;
DROP INDEX IF EXISTS notifications_tray_idx;
ALTER TABLE notifications
  DROP COLUMN IF EXISTS snoozed_until,
  DROP COLUMN IF EXISTS dismissed_at;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '206')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
