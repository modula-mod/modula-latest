-- Rollback for 188_identity_media (provisional number, see the forward
-- file): drop the identity-media history and restore schema version 187.
--
-- profile_media and profiles.avatar_url / cover_url are untouched, so the
-- current picture keeps working; the history, its reactions and its
-- comments are gone. The Pictures built-in tabs and saved profile_media
-- pointers are removed here because the restored CHECKs cannot hold them
-- (both are recreatable). The reports CHECK restore deliberately REFUSES
-- while a profile_media report exists: a moderation record is never
-- silently deleted by a rollback -- clear those rows first.

DELETE FROM greenfield_profile_tabs WHERE builtin_key = 'pictures';
DELETE FROM greenfield_saved_items WHERE item_type = 'profile_media';

DROP TABLE IF EXISTS greenfield_profile_media_comments;
DROP TABLE IF EXISTS greenfield_profile_media_reactions;
DROP TABLE IF EXISTS greenfield_profile_media_items;

ALTER TABLE greenfield_saved_items DROP CONSTRAINT IF EXISTS greenfield_saved_items_item_type_check;
ALTER TABLE greenfield_saved_items ADD CONSTRAINT greenfield_saved_items_item_type_check
  CHECK (item_type IN ('post', 'module', 'record'));

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'live-stream', 'other'));

ALTER TABLE greenfield_profile_tabs DROP CONSTRAINT IF EXISTS greenfield_profile_tabs_builtin_key_check;
ALTER TABLE greenfield_profile_tabs ADD CONSTRAINT greenfield_profile_tabs_builtin_key_check
  CHECK (builtin_key IS NULL OR builtin_key IN ('posts','media','video','modules','saved'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
