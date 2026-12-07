-- 150_live_streaming
--
-- P1 LIVE streaming (video): the live domain tables, plus the notification
-- and push plumbing for the `live.started` follower notification.
--
-- A live stream is a core domain row (see services/greenfield-api/src/
-- domains/live/): scheduled -> live -> ended, scheduled -> cancelled.
-- One live stream per host at a time (partial unique index). Viewer count
-- is approximate by design: viewers heartbeat every 30 s into
-- live_stream_viewers and the count is derived from recent heartbeats, so
-- a crashed client stops counting within a minute without a cleanup job.
--
-- Tables:
--   live_streams            one row per stream (replay_reel_id reserved
--                           for the P7 replay-as-Reel; no FK — P7 owns
--                           reels and a deleted reel must never block the
--                           stream row)
--   live_chat_messages      public moderated room log (soft delete)
--   live_stream_moderators  host-appointed moderators (host is always a mod)
--   live_stream_bans        per-stream bans (expires_at NULL = for this stream)
--   live_stream_mutes       timed chat mutes
--   live_stream_viewers     heartbeat presence (last_heartbeat_at)
--   live_stream_reactions   aggregated counters, one row per stream+emoji
--   live_stream_cohosts     v2, reserved shape only (no endpoints yet)
--   live_stream_reminders   v2, reserved shape only (no endpoints yet)
--   live_stream_keyword_filters  host keyword blocklist for this stream
--   live_age_declarations   self-declared birthdate at first go-live.
--                           No date-of-birth field exists anywhere in
--                           accounts/profiles today, so 18+ is enforced on
--                           the honour system in v1: one immutable row per
--                           actor, auditable (declared_at). There is no
--                           update path by design — a declared birthdate
--                           cannot be changed through the API.
--
-- Notifications: 'live' joins the notifications.type CHECK (migration 116
-- pattern) with a live_enabled toggle on notification_preferences and on
-- push_notification_preferences. 'live-stream' also joins the reports
-- target_type CHECK, so a viewer can report a live stream. The push trigger
-- push_category_for_notification maps 'live' to the new push_deliveries
-- category 'live', so inserting a 'live' notification row enqueues the
-- follower push exactly like a follow/like does (migration 080 trigger).

CREATE TABLE live_streams (
  id TEXT PRIMARY KEY,
  host_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 140),
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'live', 'ended', 'cancelled')),
  audience TEXT NOT NULL DEFAULT 'public' CHECK (audience IN ('public')),
  scheduled_for TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  viewer_count INTEGER NOT NULL DEFAULT 0 CHECK (viewer_count >= 0),
  peak_viewers INTEGER NOT NULL DEFAULT 0 CHECK (peak_viewers >= 0),
  chat_mode TEXT NOT NULL DEFAULT 'open'
    CHECK (chat_mode IN ('open', 'slow', 'followers', 'off')),
  recording_url TEXT,
  replay_reel_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX live_streams_host_idx ON live_streams(host_actor_id, created_at DESC);
CREATE INDEX live_streams_live_idx ON live_streams(viewer_count DESC, started_at DESC) WHERE status = 'live';
CREATE INDEX live_streams_scheduled_idx ON live_streams(scheduled_for ASC) WHERE status = 'scheduled';
CREATE UNIQUE INDEX live_streams_one_live_per_host_uidx ON live_streams(host_actor_id) WHERE status = 'live';

CREATE TABLE live_chat_messages (
  id TEXT PRIMARY KEY,
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  deleted_by TEXT REFERENCES actors(id)
);
CREATE INDEX live_chat_messages_stream_idx ON live_chat_messages(stream_id, created_at DESC, id DESC);

CREATE TABLE live_stream_moderators (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  granted_by TEXT NOT NULL REFERENCES actors(id),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);

CREATE TABLE live_stream_bans (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  banned_by TEXT NOT NULL REFERENCES actors(id),
  reason TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);

CREATE TABLE live_stream_mutes (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  muted_by TEXT NOT NULL REFERENCES actors(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);

CREATE TABLE live_stream_viewers (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);
CREATE INDEX live_stream_viewers_recent_idx ON live_stream_viewers(stream_id, last_heartbeat_at DESC);

CREATE TABLE live_stream_reactions (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  emoji TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, emoji)
);

CREATE TABLE live_stream_cohosts (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'accepted', 'removed')),
  invited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);

CREATE TABLE live_stream_reminders (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, actor_id)
);

CREATE TABLE live_stream_keyword_filters (
  stream_id TEXT NOT NULL REFERENCES live_streams(id),
  keyword TEXT NOT NULL CHECK (char_length(keyword) BETWEEN 1 AND 64),
  created_by TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stream_id, keyword)
);

CREATE TABLE live_age_declarations (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id),
  birthdate DATE NOT NULL,
  declared_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 'live-stream' is a reportable target: a viewer can report a live stream
-- through the moderation repository, like any other target type.
ALTER TABLE reports DROP CONSTRAINT reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'live-stream', 'other'));

-- 'live' notification type + toggles (migration 116 pattern).
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('follow', 'like', 'repost', 'reply', 'mention', 'module_event', 'admin_announcement', 'live'));

ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS live_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE push_notification_preferences ADD COLUMN IF NOT EXISTS live_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- The push trigger maps notification rows to push_deliveries categories.
-- 'live' notifications become 'live' pushes; the worker's push dispatcher
-- honours push_notification_preferences.live_enabled at dispatch time.
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_category_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_category_check
  CHECK (category IN ('likes', 'comments', 'replies', 'mentions', 'follows', 'messages', 'stories', 'moliboo_care', 'gubic_invites', 'system', 'live'));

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
  IF n_type = 'live' THEN RETURN 'live'; END IF;
  IF n_type = 'reply' AND (n_resource_type = 'comment' OR n_body LIKE 'replied to your comment%') THEN RETURN 'replies'; END IF;
  IF n_type = 'reply' THEN RETURN 'comments'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'story' THEN RETURN 'stories'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'moliboo' THEN RETURN 'moliboo_care'; END IF;
  IF n_type = 'module_event' AND n_resource_type = 'gubic-invite' THEN RETURN 'gubic_invites'; END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Runtime role grants (migration 148 pattern: every new table gets a
-- REVOKE + GRANT block, or the P10 SELECT-coverage test fails — the 142
-- defect class. The API owns the live domain; the worker sweeper UPDATEs
-- live_streams and DELETEs ended streams' live_stream_viewers rows, so
-- it gets those write grants too. All statements are idempotent.
REVOKE ALL ON live_streams FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_streams TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_streams TO modula_api;
GRANT SELECT, UPDATE ON live_streams TO modula_worker;
REVOKE ALL ON live_chat_messages FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_chat_messages TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_chat_messages TO modula_api;
REVOKE ALL ON live_stream_moderators FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_moderators TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_moderators TO modula_api;
REVOKE ALL ON live_stream_bans FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_bans TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_bans TO modula_api;
REVOKE ALL ON live_stream_mutes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_mutes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_mutes TO modula_api;
REVOKE ALL ON live_stream_viewers FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_viewers TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_viewers TO modula_api;
GRANT SELECT, DELETE ON live_stream_viewers TO modula_worker;
REVOKE ALL ON live_stream_reactions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_reactions TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_reactions TO modula_api;
REVOKE ALL ON live_stream_cohosts FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_cohosts TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_cohosts TO modula_api;
REVOKE ALL ON live_stream_reminders FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_reminders TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_reminders TO modula_api;
REVOKE ALL ON live_stream_keyword_filters FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_stream_keyword_filters TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_stream_keyword_filters TO modula_api;
REVOKE ALL ON live_age_declarations FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON live_age_declarations TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_age_declarations TO modula_api;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '150')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
