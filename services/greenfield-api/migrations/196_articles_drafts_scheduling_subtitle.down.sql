-- Down for 196_articles_drafts_scheduling_subtitle. Restores the
-- pre-A-S1 shapes: no subtitle on articles, drafts and scheduled posts
-- back to text + attachment content only, with their original text
-- CHECKs. Any long/article drafts or scheduled posts are lost with the
-- columns, and any article subtitles are lost with the column.

ALTER TABLE greenfield_post_drafts DROP CONSTRAINT IF EXISTS greenfield_post_drafts_article_kind_check;
ALTER TABLE greenfield_post_drafts DROP COLUMN IF EXISTS article;
ALTER TABLE greenfield_post_drafts DROP COLUMN IF EXISTS kind;
ALTER TABLE greenfield_post_drafts DROP CONSTRAINT greenfield_post_drafts_text_check;
ALTER TABLE greenfield_post_drafts
  ADD CONSTRAINT greenfield_post_drafts_text_check
  CHECK (char_length(text) <= 5000);

ALTER TABLE greenfield_scheduled_posts DROP CONSTRAINT IF EXISTS greenfield_scheduled_posts_article_kind_check;
ALTER TABLE greenfield_scheduled_posts DROP COLUMN IF EXISTS article;
ALTER TABLE greenfield_scheduled_posts DROP COLUMN IF EXISTS kind;
ALTER TABLE greenfield_scheduled_posts DROP CONSTRAINT greenfield_scheduled_posts_text_check;
ALTER TABLE greenfield_scheduled_posts
  ADD CONSTRAINT greenfield_scheduled_posts_text_check
  CHECK (char_length(text) BETWEEN 1 AND 5000);

REVOKE INSERT ON greenfield_post_articles FROM modula_worker;

ALTER TABLE greenfield_post_articles DROP COLUMN IF EXISTS subtitle;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '195')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
