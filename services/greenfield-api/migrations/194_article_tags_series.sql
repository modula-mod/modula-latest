-- 194_article_tags_series: article tags + author series (Articles A-S2).
--
-- Tags: articles gain author-supplied tags as a real field (migration 156
-- only derived hashtags from the body text). One row per (post, tag);
-- tags are stored normalised (lowercase, no leading '#', 1..80 letters /
-- numbers / underscores / hyphens — the codebase hashtag convention,
-- enforced in the post write service). The per-article cap (10) is also
-- enforced in the service, not the CHECK.
--
-- Series: an author-owned, explicitly ordered list of their own article
-- posts. Membership + position live in greenfield_article_series_items;
-- position is the author's explicit order (0-based, unique per series).
-- A post may belong to more than one series. Series reads never widen
-- article visibility: readers only ever see the items they could open
-- directly (enforced in the series service via the post read policy).

CREATE TABLE greenfield_post_article_tags (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag TEXT NOT NULL CHECK (char_length(tag) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (post_id, tag)
);

CREATE INDEX greenfield_post_article_tags_tag_idx
  ON greenfield_post_article_tags (tag, post_id);

CREATE TABLE greenfield_article_series (
  series_id TEXT PRIMARY KEY,
  author_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 2000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX greenfield_article_series_author_idx
  ON greenfield_article_series (author_actor_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_article_series_items (
  series_id TEXT NOT NULL REFERENCES greenfield_article_series(series_id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (series_id, post_id),
  UNIQUE (series_id, position)
);

CREATE INDEX greenfield_article_series_items_post_idx
  ON greenfield_article_series_items (post_id);

REVOKE ALL ON greenfield_post_article_tags, greenfield_article_series, greenfield_article_series_items FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_post_article_tags, greenfield_article_series, greenfield_article_series_items TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_post_article_tags, greenfield_article_series, greenfield_article_series_items TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '194')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
