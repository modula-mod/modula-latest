-- 143_broadcast_channels (down)
--
-- Drops the broadcast-channel tables and their event-schema registry rows
-- and restores schema version 142. Broadcast channels are user-created
-- content: dropping them loses the channels, their follows, messages,
-- reactions and polls.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'channel.created',
    'channel.updated',
    'channel.deleted',
    'channel.followed',
    'channel.unfollowed',
    'channel.message-created',
    'channel.message-deleted',
    'channel.message-reacted',
    'channel.poll-created',
    'channel.poll-voted',
    'channel.poll-updated'
  );

DROP TABLE IF EXISTS greenfield_broadcast_channel_poll_votes;
DROP TABLE IF EXISTS greenfield_broadcast_channel_poll_options;
DROP TABLE IF EXISTS greenfield_broadcast_channel_polls;
DROP TABLE IF EXISTS greenfield_broadcast_channel_message_reactions;
DROP TABLE IF EXISTS greenfield_broadcast_channel_messages;
DROP TABLE IF EXISTS greenfield_broadcast_channel_follows;
DROP TABLE IF EXISTS greenfield_broadcast_channels;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '142')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
