-- 198_article_view_counts (down)
--
-- Drops the article view-count table and restores schema version 197.
-- View rows are replaceable observations, not user content: dropping
-- them loses the recorded counts (which cannot be re-derived — there
-- is no backfill), and article reads simply stop being counted.

DROP TABLE IF EXISTS greenfield_article_views;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '197')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
