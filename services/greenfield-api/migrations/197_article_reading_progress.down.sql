-- 197_article_reading_progress (down)
--
-- Drops the article reading-progress table and restores schema version
-- 196. Recorded progress rows are reader behaviour records created by
-- this feature: dropping them loses the recorded progress and stats
-- history (which cannot be re-derived — there is no backfill), and
-- readers fall back to the on-device reading position the native
-- ArticleReadingStore already keeps.

DROP TABLE IF EXISTS greenfield_article_reading_progress;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '196')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
