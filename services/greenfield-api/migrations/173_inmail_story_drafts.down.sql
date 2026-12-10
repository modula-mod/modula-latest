-- Rollback for 173_inmail_story_drafts: drop the In-Mail and Story draft
-- tables and restore schema version 172. Draft state exists only from
-- migration 173 onward, so nothing needs converting back.

DROP TABLE IF EXISTS greenfield_story_drafts;
DROP TABLE IF EXISTS greenfield_inmail_draft_attachments;
DROP TABLE IF EXISTS greenfield_inmail_drafts;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '172')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
