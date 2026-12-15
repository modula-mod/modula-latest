-- Down for 188_page_hours_generic_notifications (provisional number).
-- A chat on 'generic' goes to 'none', never back to a named level:
-- rolling back must not put a locked chat's sender on a lock screen.
UPDATE greenfield_conversation_members SET notify_level = 'none' WHERE notify_level = 'generic';
ALTER TABLE greenfield_conversation_members
  DROP CONSTRAINT IF EXISTS greenfield_conversation_members_notify_level_check;
ALTER TABLE greenfield_conversation_members
  ADD CONSTRAINT greenfield_conversation_members_notify_level_check
  CHECK (notify_level IN ('all', 'mentions', 'none'));
ALTER TABLE greenfield_pages DROP COLUMN IF EXISTS hours, DROP COLUMN IF EXISTS away_message;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
