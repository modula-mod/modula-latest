-- 188 down (provisional number, see the up file): drop group topics.
-- Messages are kept: only their topic assignment, the topics and the
-- per-stream read and notification state go.
DROP TABLE IF EXISTS greenfield_conversation_topic_state;
ALTER TABLE greenfield_conversation_messages
  DROP CONSTRAINT IF EXISTS greenfield_conversation_messages_topic_fk,
  DROP COLUMN IF EXISTS topic_id;
DROP TABLE IF EXISTS greenfield_conversation_topics;
ALTER TABLE greenfield_conversations
  DROP CONSTRAINT IF EXISTS greenfield_conversations_topics_check,
  DROP COLUMN IF EXISTS topics_enabled;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
