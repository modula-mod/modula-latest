-- Rollback for 171_post_edit_text_cap: restore the 5,000-character cap
-- on greenfield_post_edits.new_text from migration 149 and the schema
-- version to 170. Fails if edit history rows longer than 5,000
-- characters were written while 171 was applied.

ALTER TABLE greenfield_post_edits DROP CONSTRAINT greenfield_post_edits_new_text_check;

ALTER TABLE greenfield_post_edits
  ADD CONSTRAINT greenfield_post_edits_new_text_check
  CHECK (char_length(new_text) BETWEEN 1 AND 5000);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '170')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
