-- 124_greenfield_feed_likes: per-actor likes on feeds (design §2, the
-- count Bluesky shows on a feed).
--
-- Like-store decision (Feeds Phase 1 PR 3): the existing reaction
-- primitive CANNOT hold a feed target. `greenfield_reactions.post_id` is
-- `TEXT NOT NULL REFERENCES posts(id)` with `UNIQUE(actor_id, post_id)`,
-- and `ReactionService` resolves a visible post, enforces the
-- `post.engage` policy, updates `posts` counters and enqueues post
-- notifications — every one of those steps assumes a post. Widening that
-- table (nullable post_id + feed_id) would break its UNIQUE, its policy
-- path and its audit/notification assumptions, and would drag the known
-- D1 post_likes/greenfield_reactions inconsistency into feeds. So feed
-- likes get their own minimal table, keyed by actor (consistent with
-- reactions and post likes), with counts computed by COUNT(*). No
-- sequences (avoids the ledger-security sequence-coverage check).
--
-- Reversible: likes are user preference state, re-creatable by re-liking.
-- The down migration drops the table and the chain falls back to 123.

CREATE TABLE greenfield_feed_likes (
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  feed_id TEXT NOT NULL CHECK (char_length(btrim(feed_id)) BETWEEN 1 AND 200),
  liked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (actor_id, feed_id)
);
CREATE INDEX greenfield_feed_likes_feed_idx
  ON greenfield_feed_likes(feed_id);

REVOKE ALL ON greenfield_feed_likes FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_feed_likes TO modula_worker, modula_backup;
GRANT SELECT, INSERT, DELETE ON greenfield_feed_likes TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '124')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
