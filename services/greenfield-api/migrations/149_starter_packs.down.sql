-- 149_starter_packs (down)
--
-- Drops the starter-pack tables and restores schema version 148.
-- Starter packs are user-created content: dropping them loses the packs,
-- their members and feeds, and the record of who applied them. Follows
-- created by applying a pack are ordinary follows and are NOT undone.

DROP TABLE IF EXISTS greenfield_starter_pack_follows;
DROP TABLE IF EXISTS greenfield_starter_pack_feeds;
DROP TABLE IF EXISTS greenfield_starter_pack_members;
DROP TABLE IF EXISTS greenfield_starter_packs;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '148')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
