DROP TABLE IF EXISTS greenfield_broadcast_channel_message_views;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '191')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
