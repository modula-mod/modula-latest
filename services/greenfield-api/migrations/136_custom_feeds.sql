-- 136_custom_feeds: user-created custom feeds ("Feed Builder", P3).
--
-- Bluesky/X model: any user can create, name and pin a custom feed built
-- from rules (profiles, following, hashtags, topics, keywords); feeds
-- appear in the Home switcher (GET /v1/feeds); a feed can be shared
-- (GET /v1/feeds/:feedId) and followed. Ranking reuses the for-you
-- algorithmic kind (ranking-v1) or chrono.
--
-- `greenfield_custom_feeds.definition` is the validated CustomFeedDefinition
-- JSON (see services/greenfield-api/src/domains/feeds/custom-feeds.ts):
-- `{rules: [...], ranking: "chrono" | "ranking-v1", filters?: {...}}`.
-- Rules are OR-ed at resolve time; topics match posts carrying
-- `#<topic>` (Modula topics ARE hashtags — trending topics are computed
-- from hashtags extracted from post text, worker trending/compute.ts).
-- `ranking` is denormalised out of the JSON so the resolver and the
-- atlas can read it without parsing; the stored JSON must agree with it
-- (the service writes both from the same validated definition).
--
-- `greenfield_custom_feed_follows` is the follow edge (keyed by account,
-- like pins). Built-in feeds are not followable and live in code, so
-- follows only ever reference custom-feed rows; the FK cascades on
-- feed delete. Pins/likes keep their own tables with TEXT feed_id (they
-- also cover built-ins, which have no row) and are deleted explicitly by
-- the service on feed delete.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: custom feeds are user-created content; the down migration
-- drops both tables and the chain falls back to 135.
--
-- Atlas: R-custom-feeds (account-private / replicable), R-custom-feed-follows
-- (account-private / replicable) in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_custom_feeds (
  id TEXT NOT NULL PRIMARY KEY CHECK (char_length(btrim(id)) BETWEEN 1 AND 200),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 280),
  icon TEXT NULL CHECK (icon IS NULL OR char_length(btrim(icon)) BETWEEN 1 AND 200),
  definition JSONB NOT NULL,
  ranking TEXT NOT NULL CHECK (ranking IN ('chrono', 'ranking-v1')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_custom_feeds_owner_idx
  ON greenfield_custom_feeds(owner_account_id, created_at DESC);

CREATE TABLE greenfield_custom_feed_follows (
  feed_id TEXT NOT NULL REFERENCES greenfield_custom_feeds(id) ON DELETE CASCADE,
  follower_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  followed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (feed_id, follower_account_id)
);
CREATE INDEX greenfield_custom_feed_follows_follower_idx
  ON greenfield_custom_feed_follows(follower_account_id);

REVOKE ALL ON greenfield_custom_feeds FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_custom_feeds TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_custom_feeds TO modula_api;

REVOKE ALL ON greenfield_custom_feed_follows FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_custom_feed_follows TO modula_worker, modula_backup;
GRANT SELECT, INSERT, DELETE ON greenfield_custom_feed_follows TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '136')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
