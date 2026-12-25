-- 197_article_reading_progress
--
-- Articles A-S5: per-reader reading progress + author reading stats.
--
-- REVERSAL, RECORDED PLAINLY: this migration reverses the finds 425/426
-- decision not to record reading progress (src/domains/reading/service.ts:
-- "modula does not record reading progress ... this slice deliberately
-- starts recording none"). The reversal is on Andrei's explicit
-- instruction of 2026-12-25 (17:10 GMT, main chat), which unparked this
-- slice. Watching progress is still NOT recorded; only article reading
-- progress is, and only when a signed-in reader's client reports it.
--
-- MODEL: one row per (reader, article post). The client reports the
-- furthest progress reached (fraction 0..1), the furthest block index
-- reached, and a reading-time delta in seconds; the server upserts:
-- furthest values only ever move forward (GREATEST), reading seconds
-- accumulate. finished is derived server-side at write time: progress
-- >= 0.95 OR the furthest block is the article's final block (the block
-- count is read from the stored article body, never trusted from the
-- client). finished_at is the first time the row became finished.
--
-- PRIVACY: reader_actor_id is stored because per-reader resume and the
-- aggregate counts need it. No endpoint returns per-reader rows to
-- anyone but the reader themselves (their own progress, for resume).
-- Author stats are aggregates only (counts, rates, averages over this
-- table), following the migration 134 creator-views rule. The author's
-- own reads of their own article are excluded from the author stats
-- aggregates, matching the insights rule that excludes own engagement.
--
-- ANONYMOUS PROGRESS: none. Progress writes and reads require a
-- signed-in reader; there is no anonymous row and no device id.
--
-- NO BACKFILL: progress exists only from the first client report after
-- this migration. Stats expose progressTrackingSince (the earliest
-- recorded row for the article/author) so clients can say "tracking
-- started <date>" instead of showing a flat zero past.
--
-- This slice does NOT build on A-S4's view-count table (migration 195,
-- PR #666, not on main): these stats stand on this table alone.

CREATE TABLE greenfield_article_reading_progress (
  reader_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  furthest_progress DOUBLE PRECISION NOT NULL DEFAULT 0
    CHECK (furthest_progress >= 0 AND furthest_progress <= 1),
  furthest_block_index INTEGER NOT NULL DEFAULT 0
    CHECK (furthest_block_index >= 0),
  block_count INTEGER NOT NULL DEFAULT 0
    CHECK (block_count >= 0),
  finished BOOLEAN NOT NULL DEFAULT FALSE,
  finished_at TIMESTAMPTZ,
  reading_seconds INTEGER NOT NULL DEFAULT 0
    CHECK (reading_seconds >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (reader_actor_id, post_id)
);
CREATE INDEX greenfield_article_reading_progress_post_idx
  ON greenfield_article_reading_progress(post_id);
CREATE INDEX greenfield_article_reading_progress_reader_idx
  ON greenfield_article_reading_progress(reader_actor_id, updated_at DESC);

REVOKE ALL ON greenfield_article_reading_progress FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_article_reading_progress TO modula_api;
GRANT SELECT ON greenfield_article_reading_progress TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '197')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
