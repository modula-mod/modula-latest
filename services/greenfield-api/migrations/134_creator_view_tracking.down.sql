-- 134_creator_view_tracking (down)
--
-- Drops the creator view-tracking tables and restores schema version 133.
-- View rows are replaceable observations, not user content: dropping them
-- loses the recorded view history (which cannot be re-derived — there is no
-- backfill), and insights falls back to reporting post views, profile views
-- and reach as untracked.

DROP TABLE IF EXISTS greenfield_creator_profile_views;
DROP TABLE IF EXISTS greenfield_creator_post_views;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '133')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
