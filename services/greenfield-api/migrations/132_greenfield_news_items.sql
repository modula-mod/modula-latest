-- 132_greenfield_news_items
--
-- Week Summary news feed (PR 1: ingestion): one row per ingested RSS item.
-- The worker upserts by (source_id, guid) so a re-fetch never duplicates an
-- item; the API reads this table for the `week-summary` feed (PR 2). Only
-- the headline + plain-text one-line description are stored — never
-- publisher HTML, never full article text; the client links out to `url`.
-- `news_item_id` is a surrogate key so the feed's `createdAt|id` cursor has
-- a stable single id (a guid is a URL and unsuitable as a cursor id).
-- Rows older than the worker's 14-day retention are pruned by the ingest
-- pass; the feed itself only serves the past 7 days (maxAgeHours 168).

CREATE TABLE greenfield_news_items (
  news_item_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  guid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  image_url TEXT,
  published_at TIMESTAMPTZ NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(source_id, guid)
);
CREATE INDEX greenfield_news_items_source_published_idx ON greenfield_news_items(source_id, published_at DESC);
CREATE INDEX greenfield_news_items_published_idx ON greenfield_news_items(published_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_news_items TO modula_api, modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '132')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
