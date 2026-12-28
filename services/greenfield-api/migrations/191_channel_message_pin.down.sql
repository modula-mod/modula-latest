DELETE FROM greenfield_event_schema_registry
WHERE event_type IN ('channel.message-pinned', 'channel.message-unpinned');

DROP INDEX IF EXISTS greenfield_broadcast_channel_messages_one_pin_idx;

ALTER TABLE greenfield_broadcast_channel_messages
  DROP COLUMN IF EXISTS pinned_at;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '190')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
