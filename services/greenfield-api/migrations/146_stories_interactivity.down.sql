-- 146_stories_interactivity (down)
--
-- Drops the P8 Stories+ tables and columns and restores schema version
-- 145. Stickers, sticker responses, close-friends lists, music
-- references and story edit markers are user-created content: dropping
-- them loses that content. Stories themselves are untouched.

DROP TABLE IF EXISTS greenfield_story_sticker_responses;
DROP TABLE IF EXISTS greenfield_story_stickers;
DROP TABLE IF EXISTS greenfield_close_friends;
ALTER TABLE greenfield_story_items DROP COLUMN IF EXISTS music;
ALTER TABLE greenfield_story_items DROP COLUMN IF EXISTS edited_at;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '145')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
