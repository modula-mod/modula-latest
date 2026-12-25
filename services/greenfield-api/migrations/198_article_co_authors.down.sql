-- 198_article_co_authors (down)
--
-- Drops the article co-author table and restores schema version 197.
-- Co-author rows are collaboration state for live articles: dropping
-- them ends every co-authorship (accepted co-authors lose edit rights
-- and bylines lose the co-author names); the articles themselves and
-- their owner-only edit path are untouched.

DROP TABLE IF EXISTS greenfield_article_co_authors;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '197')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
