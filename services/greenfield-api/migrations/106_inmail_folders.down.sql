-- Rollback for 106: removes the In-Mail custom-folders table and the
-- per-member folder/category/important/trashed-at columns.
DROP INDEX IF EXISTS greenfield_conversation_members_inmail_trash_idx;
DROP INDEX IF EXISTS greenfield_conversation_members_actor_inmail_folder_idx;
DROP INDEX IF EXISTS greenfield_inmail_folders_actor_idx;
DROP TABLE IF EXISTS greenfield_inmail_folders;
ALTER TABLE greenfield_conversation_members
  DROP COLUMN IF EXISTS inmail_trashed_at,
  DROP COLUMN IF EXISTS inmail_important,
  DROP COLUMN IF EXISTS inmail_category,
  DROP COLUMN IF EXISTS inmail_folder;

UPDATE schema_metadata SET value = '098', updated_at = NOW() WHERE key = 'schema_version';
