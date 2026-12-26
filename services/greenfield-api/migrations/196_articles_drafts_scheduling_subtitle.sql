-- 196_articles_drafts_scheduling_subtitle: Articles programme slice A-S1
-- (contract completion).
--
-- Three changes:
--   1. `subtitle` becomes a real field of the article contract.
--      greenfield_post_articles gains a nullable subtitle (at most 280
--      characters, matching the native editor's existing local limit).
--      Until now the subtitle was a local-only draft field in the native
--      editor and was never sent on publish.
--   2. Server post drafts (migration 087) and scheduled posts (migration
--      149) learn the full long-form payload. Both tables gain:
--        kind    — 'text' (ordinary post; media still derived from the
--                  attachment content at publish), 'long' or 'article'.
--        article — the normalized CreateArticleInput JSONB (title,
--                  subtitle, header image, block body), present exactly
--                  when kind = 'article'.
--      The text CHECKs widen to the long-post cap (10,000) and stop
--      requiring text: an article draft/scheduled post stores empty text
--      and carries its content in the article payload, exactly like a
--      published article post (whose posts.text is the derived body).
--   3. The worker publishes scheduled articles, so it needs INSERT on
--      greenfield_post_articles (migration 156 granted it SELECT only);
--      the article row is inserted in the same transaction as the post.
--
-- Migration number coordination: authored as 193 on a tip-190 base and
-- renumbered to 196 when it landed, after 191 (channel message pin),
-- 192 (channel message views), 193 (channel notification preferences),
-- 194 (GAIA memory) and 195 (AKI pipeline runs) reached main first.

ALTER TABLE greenfield_post_articles
  ADD COLUMN subtitle TEXT CHECK (subtitle IS NULL OR char_length(subtitle) <= 280);

ALTER TABLE greenfield_post_drafts DROP CONSTRAINT greenfield_post_drafts_text_check;

ALTER TABLE greenfield_post_drafts
  ADD CONSTRAINT greenfield_post_drafts_text_check
  CHECK (char_length(text) <= 10000);

ALTER TABLE greenfield_post_drafts
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'long', 'article')),
  ADD COLUMN article JSONB,
  ADD CONSTRAINT greenfield_post_drafts_article_kind_check
    CHECK ((kind = 'article') = (article IS NOT NULL));

ALTER TABLE greenfield_scheduled_posts DROP CONSTRAINT greenfield_scheduled_posts_text_check;

ALTER TABLE greenfield_scheduled_posts
  ADD CONSTRAINT greenfield_scheduled_posts_text_check
  CHECK (char_length(text) <= 10000);

ALTER TABLE greenfield_scheduled_posts
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'long', 'article')),
  ADD COLUMN article JSONB,
  ADD CONSTRAINT greenfield_scheduled_posts_article_kind_check
    CHECK ((kind = 'article') = (article IS NOT NULL));

GRANT INSERT ON greenfield_post_articles TO modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '196')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
