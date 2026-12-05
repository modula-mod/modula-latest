-- 150_p12_long_form_posts: long-form posts (P12, "Articles" module).
--
-- Two new post kinds, X Articles / Threads Snippets model:
--   'long'    — a 10,000-character long post (Threads Snippets, Sep 2025).
--   'article' — a full article post: title, header image, structured
--               blocks (headings, formatting, inline media) with
--               server-rendered HTML. The article body lives in
--               greenfield_post_articles; posts.text carries the derived
--               plain-text body so search indexing, hashtag extraction and
--               trending keep working on it unchanged.
--
-- The posts.text CHECK grows to 100,000 characters (the article body
-- cap); the per-kind limits (5,000 text / 10,000 long / 100,000 article
-- body) are enforced in the post write service, not the CHECK.
-- The posts.kind CHECK gains the two kinds. Both CHECKs were created
-- inline in 001_init_schema, so Postgres auto-named them
-- posts_kind_check / posts_text_check.

ALTER TABLE posts DROP CONSTRAINT posts_kind_check;

ALTER TABLE posts
  ADD CONSTRAINT posts_kind_check
  CHECK (kind IN ('text', 'media', 'link', 'module', 'long', 'article'));

ALTER TABLE posts DROP CONSTRAINT posts_text_check;

ALTER TABLE posts
  ADD CONSTRAINT posts_text_check
  CHECK (text IS NULL OR char_length(text) <= 100000);

CREATE TABLE greenfield_post_articles (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  header_image_attachment_id TEXT REFERENCES attachments(attachment_id),
  body JSONB NOT NULL,
  body_text TEXT NOT NULL CHECK (char_length(body_text) BETWEEN 1 AND 100000),
  reading_time_minutes INTEGER NOT NULL CHECK (reading_time_minutes >= 1),
  word_count INTEGER NOT NULL CHECK (word_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_post_articles_header_image_idx
  ON greenfield_post_articles (header_image_attachment_id)
  WHERE header_image_attachment_id IS NOT NULL;

REVOKE ALL ON greenfield_post_articles FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_articles TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_articles TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '150')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
