-- 136_custom_feeds (down)
--
-- Drops the custom-feed tables and restores schema version 135.
-- Custom feeds are user-created content: dropping them loses the feeds,
-- their follows, and any pins/likes on them (pins/likes rows for custom
-- feed ids are deleted explicitly, since those tables use TEXT feed_id
-- with no FK to this table).

DELETE FROM greenfield_feed_pins
WHERE feed_id IN (SELECT id FROM greenfield_custom_feeds);
DELETE FROM greenfield_feed_likes
WHERE feed_id IN (SELECT id FROM greenfield_custom_feeds);
DROP TABLE IF EXISTS greenfield_custom_feed_follows;
DROP TABLE IF EXISTS greenfield_custom_feeds;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '135')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
