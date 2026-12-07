-- 159_p20_year_in_review_recaps (down)
--
-- Drops the year-recap snapshots and restores schema version 158.
-- Loses generated snapshots only: every card is recomputable from the
-- source tables (posts, reactions, comments, follows, views, stories,
-- reels, play sessions, Moliboo events), so nothing of substance is lost.

DROP TABLE IF EXISTS greenfield_year_recaps;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '158')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
