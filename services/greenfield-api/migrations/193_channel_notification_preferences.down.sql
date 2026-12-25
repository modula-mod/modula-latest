-- Down for 193_channel_notification_preferences: drop the per-follower
-- preference columns and restore the notifications type CHECK exactly as
-- migration 150 left it (without 'channel'). Any 'channel' notification
-- rows written while 193 was applied must be deleted before this runs,
-- or the restored CHECK will fail — that is intentional: a rollback that
-- silently orphaned rows would be worse.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('follow', 'like', 'repost', 'reply', 'mention', 'module_event', 'admin_announcement', 'live'));

ALTER TABLE greenfield_broadcast_channel_follows
  DROP COLUMN IF EXISTS muted,
  DROP COLUMN IF EXISTS notification_level;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '190')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
