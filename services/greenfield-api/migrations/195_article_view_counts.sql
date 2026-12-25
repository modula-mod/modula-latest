-- 195_article_view_counts
--
-- Articles A-S4: server-side article view counting. Until now nothing in
-- the posts domain recorded that an article was read at all, so an author
-- could not see even a total view count for their article.
--
-- DESIGN — this follows the codebase's existing view-tracking pattern
-- (greenfield_creator_post_views, migration 134) exactly:
--
-- DEDUP: one row per (viewer, article, UTC day). The
-- UNIQUE(viewer_key, post_id, viewed_date) constraint is the dedup —
-- ingestion inserts ON CONFLICT DO NOTHING, so re-opening the article,
-- a retry or a double-send can never inflate the count. Raw impression
-- counts (every read, including repeats inside a day) are NOT tracked.
--
-- IDENTITY: viewer_key is `actor:<actorId>` for a signed-in reader. An
-- anonymous public read has no actor, so its key is
-- `anon:<sha256(ip + user-agent)>`, derived server-side at read time —
-- the raw IP and user-agent are never stored, only the hash, so the
-- same anonymous reader dedups within the day like a signed-in one.
--
-- AUTHOR'S OWN VIEWS are never recorded (skipped at ingestion), matching
-- migration 134's rule for post views: an author re-reading or
-- previewing their own article must not inflate its count.
--
-- DATE: viewed_date is the UTC date the server received the read. No
-- client timestamp is accepted — a client clock must never be able to
-- backdate a view into an earlier day.
--
-- PRIVACY / SCOPE: viewer_key is stored only because dedup needs it. It
-- is never returned by any endpoint; the only read is COUNT(*) for the
-- article's author (PostArticleDto.viewCount, author-only). Nothing
-- about the read beyond the day is kept: no progress, no position, no
-- completion, no per-reader reading history — the reading domain's
-- documented decision stands (src/domains/reading/service.ts, finds
-- 425/426: modula does not record reading progress). This table is a
-- count of reads, not a record of reading.
--
-- A separate table rather than rows in greenfield_creator_post_views:
-- that table's ingestion contract is client-emitted feed/profile
-- impressions (POST /v1/creator/impressions) for any post kind, while
-- an article view here is a server-observed full read of the article
-- body via GET /v1/posts/:postId/article — a different, stronger signal
-- that also has to cover anonymous readers, which the actor-keyed
-- creator table cannot hold. Article views therefore do not feed
-- creator insights; wiring them in is a follow-up decision, not this
-- slice.
--
-- NO BACKFILL: there is no history to recover. Counts are zero before
-- the first recorded row after this migration lands.
--
-- COORDINATION: migration number 195 is reserved for this slice
-- (Articles A-S4). 191 is claimed by a parked branch, 192 is left for
-- Channels Wave 1, 193/194/196 are reserved for sibling Articles
-- slices. If a sibling lands first, this migration renumbers at merge
-- time (the repo's established pattern — P12 went 150 -> 156).

CREATE TABLE greenfield_article_views (
  view_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  viewer_key TEXT NOT NULL,
  viewed_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(viewer_key, post_id, viewed_date)
);
CREATE INDEX greenfield_article_views_post_day_idx ON greenfield_article_views(post_id, viewed_date DESC);
CREATE INDEX greenfield_article_views_viewer_day_idx ON greenfield_article_views(viewer_key, viewed_date DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_article_views TO modula_api;
GRANT SELECT ON greenfield_article_views TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '195')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
