-- 116_admin_announcement_activity
--
-- Admin sends from notifications.modula.digital also appear in each
-- recipient's in-app Activity feed (GET /v1/notifications). The mirror is
-- written by AdminPushSendService.create as a notification.create outbox
-- event of type 'admin_announcement' (in-app channel only — never a second
-- push), and the worker's handleNotificationCreate persists it like any
-- other notification, honouring in_app_enabled, category_preferences and
-- the new admin_announcement_enabled toggle.
--
-- The 'type' CHECK on notifications is the auto-generated inline-check
-- constraint from 002 (notifications_type_check); no later migration has
-- renamed it.

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('follow', 'like', 'repost', 'reply', 'mention', 'module_event', 'admin_announcement'));

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS deep_link TEXT;

ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS admin_announcement_enabled BOOLEAN NOT NULL DEFAULT TRUE;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '116')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
