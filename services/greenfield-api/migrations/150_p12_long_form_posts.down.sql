-- Down migration for 150_p12_long_form_posts: drop the article table and
-- restore the posts kind/text CHECKs to their pre-P12 shape.

DROP TABLE IF EXISTS greenfield_post_articles;

ALTER TABLE posts DROP CONSTRAINT posts_kind_check;

ALTER TABLE posts
  ADD CONSTRAINT posts_kind_check
  CHECK (kind IN ('text', 'media', 'link', 'module'));

ALTER TABLE posts DROP CONSTRAINT posts_text_check;

ALTER TABLE posts
  ADD CONSTRAINT posts_text_check
  CHECK (text IS NULL OR char_length(text) <= 5000);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '149')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
