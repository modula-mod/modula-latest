DROP TABLE IF EXISTS greenfield_article_series_items;
DROP TABLE IF EXISTS greenfield_article_series;
DROP TABLE IF EXISTS greenfield_post_article_tags;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '196')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
