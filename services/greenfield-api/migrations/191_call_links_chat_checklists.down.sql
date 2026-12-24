-- 188 down: drop call links and checklists, restore the kind checks.
-- Call-room conversations and checklist messages created by this feature
-- are removed first so the restored checks can apply.
DROP TABLE IF EXISTS greenfield_message_checklist_events;
DROP TABLE IF EXISTS greenfield_message_checklist_item_replies;
DROP TABLE IF EXISTS greenfield_message_checklist_items;
DROP TABLE IF EXISTS greenfield_message_checklists;
DROP TABLE IF EXISTS greenfield_call_link_access;
DROP TABLE IF EXISTS greenfield_call_links;
DELETE FROM greenfield_conversation_messages WHERE message_kind = 'checklist';
DELETE FROM greenfield_conversations WHERE kind = 'call_room';
ALTER TABLE greenfield_conversation_messages
  DROP CONSTRAINT IF EXISTS greenfield_conversation_messages_message_kind_check;
ALTER TABLE greenfield_conversation_messages
  ADD CONSTRAINT greenfield_conversation_messages_message_kind_check
  CHECK (message_kind IN ('text', 'voice', 'media'));
ALTER TABLE greenfield_conversations DROP CONSTRAINT IF EXISTS greenfield_conversations_kind_check;
ALTER TABLE greenfield_conversations
  ADD CONSTRAINT greenfield_conversations_kind_check
  CHECK (kind IN ('direct', 'inmail', 'group'));
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '190')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
