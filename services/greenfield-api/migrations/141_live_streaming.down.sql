-- 141_live_streaming (down)
--
-- Drops every P1 LIVE table, removes the 'live' notification type and
-- toggles, and restores the migration 080 push trigger function and the
-- push_deliveries category CHECK. Fails if a live stream still references
-- a row that outlives it — the tables are dropped first, so nothing can
-- dangle; the notification/push restores refuse only if a 'live'
-- notification or a 'live' push delivery still exists, which is the point:
-- clear those rows first rather than silently orphaning them.

DROP TABLE IF EXISTS live_age_declarations;
DROP TABLE IF EXISTS live_stream_keyword_filters;
DROP TABLE IF EXISTS live_stream_reminders;
DROP TABLE IF EXISTS live_stream_cohosts;
DROP TABLE IF EXISTS live_stream_reactions;
DROP TABLE IF EXISTS live_stream_viewers;
DROP TABLE IF EXISTS live_stream_mutes;
DROP TABLE IF EXISTS live_stream_bans;
DROP TABLE IF EXISTS live_stream_moderators;
DROP TABLE IF EXISTS live_chat_messages;
DROP TABLE IF EXISTS live_streams;

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('follow', 'like', 'repost', 'reply', 'mention', 'module_event', 'admin_announcement'));

ALTER TABLE reports DROP CONSTRAINT reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'other'));

ALTER TABLE notification_preferences DROP COLUMN IF EXISTS live_enabled;
ALTER TABLE push_notification_preferences DROP COLUMN IF EXISTS live_enabled;

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_category_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_category_check
  CHECK (category IN ('likes', 'comments', 'replies', 'mentions', 'follows', 'messages', 'stories', 'moliboo_care', 'gubic_invites', 'system'));

CREATE OR REPLACE FUNCTION push_category_for_notification(n_type TEXT, n_resource_type TEXT, n_category TEXT, n_body TEXT) RETURNS TEXT AS $$
BEGIN
  IF n_category IS NOT NULL AND n_category <> 'social' THEN
    IF n_resource_type = 'moliboo' THEN RETURN 'moliboo_care'; END IF;
    IF n_resource_type = 'gubic-invite' THEN RETURN 'gubic_invites'; END IF;
    RETURN NULL;
  END IF;
  IF n_type = 'like' THEN RETURN 'likes'; END IF;
  IF n_type = 'follow' THEN RETURN 'follows'; END IF;
  IF n_type = 'mention' THEN RETURN 'mentions'; END IF;
  IF n_type = 'reply' AND (n_resource_type = 'comment' OR n_body LIKE 'replied to your comment%') THEN RETURN 'replies'; END IF;
  IF n_type = 'reply' THEN RETURN 'comments'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'story' THEN RETURN 'stories'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'moliboo' THEN RETURN 'moliboo_care'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'gubic-invite' THEN RETURN 'gubic_invites'; END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '140')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
