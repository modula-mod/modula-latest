-- 193_channel_notification_preferences: per-follower channel notification
-- preferences and the 'channel' notification type (Channels Wave 1, S3).
--
-- Preference model (on the follows relationship, migration 143's table —
-- a preference is a property of one follower's edge to one channel, so it
-- lives on greenfield_broadcast_channel_follows, not on the channel and
-- not on the global notification_preferences row):
--
--   notification_level TEXT 'all' | 'highlights' | 'none', default 'all'
--     all        — notify for every announcement.
--     highlights — notify only for highlight announcements: pinned, poll,
--                  or media (photo / video / voice) announcements. Plain
--                  text does not notify. (The rule is implemented in the
--                  worker fan-out, notifications/channel.ts.)
--     none       — never notify.
--   muted BOOLEAN, default FALSE — a separate flag, NOT folded into
--     level='none': muting is the channel-level mute state clients render
--     (the bell/speaker toggle on the channel), and it suppresses ALL
--     notifications while muted regardless of level, without destroying
--     the follower's chosen level — unmuting restores the previous level.
--     Folding mute into 'none' would lose that distinction.
--
-- Existing follow rows take the defaults ('all', not muted), which is the
-- pre-193 behaviour: every follower was eligible for every announcement
-- (nothing notified before this slice, so no follower loses anything).
--
-- The fan-out writes in-app notifications with type 'channel', so the
-- notifications type CHECK (last widened by migration 150 for 'live') is
-- widened once more. Push: there is deliberately NO new push category —
-- push_category_for_notification has no mapping for 'channel', so these
-- rows are in-app only (the priority classifier also tiers them 'digest'
-- by default, which never enqueues an immediate push).
--
-- Grants are unchanged: migration 143 already gave modula_api full DML
-- and modula_worker SELECT on the follows table, and the worker already
-- inserts into notifications. No sequences. Reversible: the down
-- migration drops the two columns and restores the 150 type CHECK; the
-- chain falls back to the previous tip.

ALTER TABLE greenfield_broadcast_channel_follows
  ADD COLUMN notification_level TEXT NOT NULL DEFAULT 'all'
    CHECK (notification_level IN ('all', 'highlights', 'none')),
  ADD COLUMN muted BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('follow', 'like', 'repost', 'reply', 'mention', 'module_event', 'admin_announcement', 'live', 'channel'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '193')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
