-- 188_quiet_rules (X audit finds 401 and 407, PROVISIONAL number: main tip
-- is 187 and #493 principals was directed next at 188, so this renumbers
-- after it; fenced tip assertions are not touched here).
--
-- 401: a topic can REST for 24 hours. A topic in Modula is an explicit
-- hashtag on a post (migration 142), never an inferred interest, so the
-- reason a post is held back is always showable: it carries #tag. Rests
-- apply only to suggested/ranked surfaces (For You, Explore); the
-- chronological Following feed, explicit topic/hashtag timelines, custom
-- feeds a person built themselves and search are untouched. A rest is a
-- separate expiring row, not a mode of the permanent algorithm controls,
-- so expiry can never erase a more/less/muted choice.
--
-- 407: one identity's reposts can be quieted without muting the identity.
-- Reposts never enter any Modula feed or search result (post_reposts feeds
-- counts, the viewer's own reposted flag and notifications only), so the
-- honest enforced surface is new repost notifications, checked by the
-- worker at creation where the kind is exact -- quote notifications share
-- the legacy 'repost' type in the notifications table and must not be
-- caught by this rule. content_type is a checked column so a later type
-- is a widening, not a new table, but only 'reposts' exists today.
--
-- 404 (one pinnable registry) needs no table: greenfield_feed_pins already
-- holds per-account ordered pins, and topics/communities/channels pin into
-- it under namespaced ids (topic:<slug>, community:<id>, channel:<id>).
-- Built-in feed ids are slugs and custom feed ids are UUIDs, so a namespaced
-- id can never collide with a feed, and one position column gives one order.

CREATE TABLE greenfield_topic_rests (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  tag TEXT NOT NULL CHECK (char_length(btrim(tag)) BETWEEN 1 AND 80),
  rests_until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, tag)
);
CREATE INDEX greenfield_topic_rests_until_idx ON greenfield_topic_rests (rests_until);

CREATE TABLE greenfield_author_content_quiet (
  viewer_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  author_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL CHECK (content_type IN ('reposts')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (viewer_actor_id, author_actor_id, content_type),
  CONSTRAINT greenfield_author_content_quiet_not_self CHECK (viewer_actor_id <> author_actor_id)
);

REVOKE ALL ON greenfield_topic_rests FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_topic_rests TO modula_api;
GRANT SELECT ON greenfield_topic_rests TO modula_worker, modula_backup;
REVOKE ALL ON greenfield_author_content_quiet FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_author_content_quiet TO modula_api;
GRANT SELECT ON greenfield_author_content_quiet TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
