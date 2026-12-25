-- 198_article_co_authors
--
-- Articles A-S6: article co-authoring. Until now the posts domain had no
-- collaborator concept at all: PostArticleService.updateArticle enforced
-- "Only the post author can edit its article", so a second person could
-- never help write a published article.
--
-- MODEL: one row per (article post, co-author). The row is the whole
-- lifecycle:
--   invited  — the owner has invited this actor; no edit rights yet.
--   accepted — the invitee accepted; they can edit the article body via
--              PATCH /v1/posts/:postId/article.
--   declined — the invitee declined. The row is kept as the record of
--              the refusal; a later re-invite by the owner moves the
--              same row back to 'invited' (responded_at cleared).
-- Removal (by the owner, or by the co-author themselves) deletes the
-- row outright: there is no 'removed' status, so a removed co-author
-- loses edit rights immediately and a later re-invite starts fresh.
--
-- PUBLISH RULE (decided for this slice, the simpler rule): only the
-- article's owner (posts.author_actor_id) can publish, change the
-- audience, or delete the article post. Those paths stay author-only in
-- the post write service and are untouched here. Co-authors edit
-- content only.
--
-- CAP: at most 10 co-authors per article, counting rows in 'invited' or
-- 'accepted' (declined rows do not consume a slot). Enforced in
-- ArticleCoAuthorService.invite.
--
-- BYLINE: only 'accepted' rows ever appear in an article's byline
-- (PostArticleDto.coAuthors and the feed/profile summary). Invited and
-- declined people are never shown as authors.
--
-- COORDINATION: migration number 198 is reserved for this slice
-- (Articles A-S6). 191 is claimed by a parked branch, 192 is left for
-- Channels Wave 1, 193/194/195/196/197 are reserved for sibling
-- Articles slices. If a sibling lands first, this migration renumbers
-- at merge time (the repo's established pattern — P12 went 150 -> 156).

CREATE TABLE greenfield_article_co_authors (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  co_author_actor_id TEXT NOT NULL REFERENCES actors(id),
  invited_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'accepted', 'declined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  PRIMARY KEY (post_id, co_author_actor_id)
);
CREATE INDEX greenfield_article_co_authors_co_author_idx
  ON greenfield_article_co_authors (co_author_actor_id, status);
CREATE INDEX greenfield_article_co_authors_post_status_idx
  ON greenfield_article_co_authors (post_id, status);

REVOKE ALL ON greenfield_article_co_authors FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_article_co_authors TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_article_co_authors TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '198')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
