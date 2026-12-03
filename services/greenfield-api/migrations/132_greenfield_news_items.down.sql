-- 132_greenfield_news_items (down)
--
-- Drops the ingested-news table and restores schema version 131.
-- News rows are a replaceable cache of public RSS items: dropping them
-- loses nothing the next ingest pass cannot re-fetch.

DROP TABLE IF EXISTS greenfield_news_items;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '131')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
