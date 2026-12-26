-- 192_channel_message_views: announcement view counts for broadcast
-- channels (Channels Wave 1, S2).
--
-- Follows the story-views pattern (migration 028, greenfield_story_views):
-- one row per (message, viewer) with the pair as the primary key, so a
-- viewer's first view of an announcement counts and repeat views never
-- double-count. Like every other channel count (followers, messages,
-- reactions — migration 143), the count itself is computed by query at
-- DTO assembly, never denormalized onto the message row.
--
-- Only authenticated viewers are recorded: the view endpoint requires a
-- session (the stories precedent — actor_id is NOT NULL), so anonymous
-- reads of a public channel do not move the count. Recording a view is a
-- primary-identity action like reacting or voting: the route refuses a
-- non-primary X-Acting-Actor, so one account cannot count once per
-- identity it can act as.
--
-- Views are private analytics data, like story views and poll votes: no
-- audit row and no outbox event per view (the stories / reels recordView
-- precedent). The aggregate count is exposed only to the message author
-- (the channel owner) in the message DTO; every other reader receives
-- viewCount: null (the channel-poll totalVotes hiding precedent).
--
-- No sequences. Atlas: R-broadcast-channel-message-views
-- (account-private / non-replicable) in
-- tools/decentralisation-atlas/classifications.mjs.
--
-- Reversible: dropping the table loses the recorded views; the down
-- migration drops it and the chain falls back to 190.

CREATE TABLE greenfield_broadcast_channel_message_views (
  message_id TEXT NOT NULL REFERENCES greenfield_broadcast_channel_messages(message_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, actor_id)
);

CREATE INDEX greenfield_broadcast_channel_message_views_viewer_idx
  ON greenfield_broadcast_channel_message_views (actor_id, viewed_at DESC);

REVOKE ALL ON greenfield_broadcast_channel_message_views FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_broadcast_channel_message_views TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_broadcast_channel_message_views TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '192')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
