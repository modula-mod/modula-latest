-- 124_greenfield_feed_likes (down)
--
-- Reversible by design (see the up migration): feed likes are user
-- preference state, re-creatable by re-liking, so dropping the table on
-- downgrade loses nothing that cannot be restored by the account.

DROP TABLE IF EXISTS greenfield_feed_likes;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '123')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
