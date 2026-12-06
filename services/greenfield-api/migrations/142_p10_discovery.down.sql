-- 142_p10_discovery (down)
--
-- Drops the P10 discovery tables and restores schema version 141.
-- Hashtag follows and algorithm topic controls are per-account preferences:
-- dropping them loses follows and tuning, not user content.

DROP TABLE IF EXISTS greenfield_algorithm_topic_controls;
DROP TABLE IF EXISTS greenfield_hashtag_follows;
DROP TABLE IF EXISTS greenfield_topic_feeds;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
