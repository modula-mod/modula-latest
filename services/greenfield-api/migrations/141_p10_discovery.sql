-- 141_p10_discovery: hashtag timelines + discovery polish (FEATURES.md §12 P10).
--
-- Three tables:
-- - greenfield_topic_feeds: curated topic feeds (STEM/Local-style). A topic
--   feed is either `hashtag` (posts carrying any of its tags, via the P3
--   custom-feed hashtag rule) or `local` (posts by authors whose public
--   profile location matches the viewer's location). The slug is the stable
--   identity (built-in feed ids are slugs too); there is no separate id.
-- - greenfield_hashtag_follows: one row per (account, followed hashtag).
-- - greenfield_algorithm_topic_controls: "Your Algorithm" topic controls —
--   one preference per (account, tag): more / less / muted. The Explore
--   grid reads these; the for-you home feed does not yet (follow-up).
--
-- Seeds: STEM (hashtag kind) and Local (local kind) — the two topic feeds
-- P10 names. The registry is generic: more curated feeds can be added by
-- later migrations or admin tooling without a schema change.

CREATE TABLE greenfield_topic_feeds (
  slug TEXT NOT NULL PRIMARY KEY CHECK (char_length(btrim(slug)) BETWEEN 1 AND 80),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 280),
  icon TEXT NULL CHECK (icon IS NULL OR char_length(btrim(icon)) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('hashtag', 'local')),
  tags TEXT[] NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ NULL
);

CREATE TABLE greenfield_hashtag_follows (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  tag TEXT NOT NULL CHECK (char_length(btrim(tag)) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, tag)
);

CREATE TABLE greenfield_algorithm_topic_controls (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  tag TEXT NOT NULL CHECK (char_length(btrim(tag)) BETWEEN 1 AND 80),
  preference TEXT NOT NULL CHECK (preference IN ('more', 'less', 'muted')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, tag)
);

INSERT INTO greenfield_topic_feeds (slug, title, description, icon, kind, tags, sort_order) VALUES
  ('stem', 'STEM', 'Science, technology, engineering and mathematics — posts tagged across the sciences.', 'flask', 'hashtag',
    ARRAY['science', 'technology', 'engineering', 'mathematics', 'maths', 'physics', 'chemistry', 'biology', 'space', 'coding', 'ai', 'robotics', 'stem'], 1),
  ('local', 'Local', 'Posts from people near you — matched on the location on your profile.', 'pin', 'local', '{}', 2);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
