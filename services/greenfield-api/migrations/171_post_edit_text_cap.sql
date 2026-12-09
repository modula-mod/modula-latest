-- 171_post_edit_text_cap: raise the greenfield_post_edits.new_text cap
-- from 5,000 to 10,000 characters so it matches the limit the post
-- write service advertises for long posts.
--
-- Bug (found 2026-12-08): migration 149 created greenfield_post_edits
-- with CHECK (char_length(new_text) BETWEEN 1 AND 5000), but P12
-- (migration 156, services/greenfield-api/src/domains/posts/
-- article-content.ts) lets a 'long' post hold 10,000 characters
-- (LONG_POST_TEXT_MAX), and the edit path (domains/posts/writes.ts
-- update) validates against that per-kind cap. Editing a long post to
-- anywhere between 5,001 and 10,000 characters passed API validation
-- and then failed the edit-history insert with a Postgres check
-- violation (23514), which the route surfaced as a 500.
--
-- The posts.text CHECK already allows 100,000 characters (migration
-- 156); this migration brings the edit-history cap in line with the
-- largest text the generic edit path can write. Article posts are
-- edited through the article route, not through writes.update, so no
-- larger cap is needed here. previous_text carries no cap and is
-- unchanged.
--
-- Reversible: the down migration restores the 5,000 cap (and fails if
-- edit rows longer than 5,000 characters exist by then — those rows
-- are only possible because of this fix, so that is the honest
-- outcome).

ALTER TABLE greenfield_post_edits DROP CONSTRAINT greenfield_post_edits_new_text_check;

ALTER TABLE greenfield_post_edits
  ADD CONSTRAINT greenfield_post_edits_new_text_check
  CHECK (char_length(new_text) BETWEEN 1 AND 10000);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '171')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
