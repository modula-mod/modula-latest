-- 155_starter_packs: shareable starter packs (P11, FEATURES.md §12).
--
-- Bluesky/X model: a pack is a shareable list of up to 150 accounts plus
-- up to 3 custom feeds (P3, migration 136). A new user taps once
-- (POST /v1/starter-packs/:packId/follow) and follows everyone in the
-- pack plus the feeds in it. GET /v1/starter-packs/:packId is the
-- shared-link target (auth-optional preview, like GET /v1/feeds/:feedId).
--
-- Members are stored as actor ids (the same ids custom-feed `profiles`
-- rules carry), in pack order (`position`). Membership is format-checked
-- only at write time: an actor id may name an account that is deleted or
-- private by resolve time, so resolve reports it as unavailable instead
-- of failing the whole pack, and follow-all skips it with a per-member
-- status. Feeds MUST be existing custom feeds at write time (a built-in
-- feed id is not in greenfield_custom_feeds, so it is rejected as
-- unknown); the FK cascades when a feed is deleted, so a pack never
-- dangles.
--
-- `greenfield_starter_pack_follows` records who applied a pack (one-tap
-- follow). It is not an undo: applying a pack follows people and feeds,
-- and those follows live on as ordinary follows afterwards.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: packs are user-created content; the down migration drops
-- all four tables and the chain falls back to 154.
--
-- Atlas: R-starter-packs, R-starter-pack-members, R-starter-pack-feeds,
-- R-starter-pack-follows (account-private / replicable) in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_starter_packs (
  id TEXT NOT NULL PRIMARY KEY CHECK (char_length(btrim(id)) BETWEEN 1 AND 200),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 280),
  icon TEXT NULL CHECK (icon IS NULL OR char_length(btrim(icon)) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_starter_packs_owner_idx
  ON greenfield_starter_packs(owner_account_id, created_at DESC);

CREATE TABLE greenfield_starter_pack_members (
  pack_id TEXT NOT NULL REFERENCES greenfield_starter_packs(id) ON DELETE CASCADE,
  member_actor_id TEXT NOT NULL CHECK (char_length(btrim(member_actor_id)) BETWEEN 1 AND 200),
  position INT NOT NULL CHECK (position >= 0),
  PRIMARY KEY (pack_id, member_actor_id)
);
CREATE INDEX greenfield_starter_pack_members_pack_idx
  ON greenfield_starter_pack_members(pack_id, position);

CREATE TABLE greenfield_starter_pack_feeds (
  pack_id TEXT NOT NULL REFERENCES greenfield_starter_packs(id) ON DELETE CASCADE,
  feed_id TEXT NOT NULL REFERENCES greenfield_custom_feeds(id) ON DELETE CASCADE,
  position INT NOT NULL CHECK (position >= 0),
  PRIMARY KEY (pack_id, feed_id)
);
CREATE INDEX greenfield_starter_pack_feeds_pack_idx
  ON greenfield_starter_pack_feeds(pack_id, position);

CREATE TABLE greenfield_starter_pack_follows (
  pack_id TEXT NOT NULL REFERENCES greenfield_starter_packs(id) ON DELETE CASCADE,
  follower_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  followed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pack_id, follower_account_id)
);
CREATE INDEX greenfield_starter_pack_follows_follower_idx
  ON greenfield_starter_pack_follows(follower_account_id);

REVOKE ALL ON greenfield_starter_packs FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_starter_packs TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_starter_packs TO modula_api;

REVOKE ALL ON greenfield_starter_pack_members FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_starter_pack_members TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_starter_pack_members TO modula_api;

REVOKE ALL ON greenfield_starter_pack_feeds FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_starter_pack_feeds TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_starter_pack_feeds TO modula_api;

REVOKE ALL ON greenfield_starter_pack_follows FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_starter_pack_follows TO modula_worker, modula_backup;
GRANT SELECT, INSERT, DELETE ON greenfield_starter_pack_follows TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '155')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
