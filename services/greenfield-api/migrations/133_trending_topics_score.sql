-- 133_trending_topics_score
--
-- Creator Studio foundations (b): live trending-topics computation.
-- The worker's trending pass (services/greenfield-worker/src/trending/)
-- recomputes `trending_topics` from real post activity every 15 minutes
-- and writes one row per trending hashtag. This migration adds the two
-- columns that pass needs, so the Discover feed can serve the computed
-- ranking instead of the hand-written seed order:
--   * `score` — the decayed engagement score (see the trending module
--     header for the formula). Higher scores trend first.
--   * `rank_basis` — what the score actually measures: 'engagement'
--     until real post-view data exists, 'views' once the view-data
--     hook is wired to foundation (a)'s view tracking. The ranking is
--     NEVER presented as a view ranking while the basis is engagement.
-- `post_count` keeps its honest meaning: the number of distinct public
-- posts in the 7-day window carrying the hashtag. Both new columns have
-- defaults so existing rows (including the preview seeds and rows
-- inserted by tests) stay valid without a backfill.
-- The index matches the Discover read order (score, then post count).

ALTER TABLE trending_topics ADD COLUMN IF NOT EXISTS score DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE trending_topics ADD COLUMN IF NOT EXISTS rank_basis TEXT NOT NULL DEFAULT 'engagement'
  CHECK (rank_basis IN ('engagement', 'views'));

CREATE INDEX IF NOT EXISTS trending_topics_score_idx ON trending_topics(score DESC, post_count DESC);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '133')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
