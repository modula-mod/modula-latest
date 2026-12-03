-- 133_trending_topics_score (down)
--
-- Drops the computed-ranking columns and restores schema version 132.
-- The rows themselves are a replaceable cache: the next trending pass
-- recomputes them, and the preview seeds remain valid without the new
-- columns (the Discover feed falls back to post_count order).

DROP INDEX IF EXISTS trending_topics_score_idx;
ALTER TABLE trending_topics DROP COLUMN IF EXISTS rank_basis;
ALTER TABLE trending_topics DROP COLUMN IF EXISTS score;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '132')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
