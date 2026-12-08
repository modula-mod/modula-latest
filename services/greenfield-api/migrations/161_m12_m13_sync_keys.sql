-- 161_m12_m13_sync_keys: collection create idempotency keys (M12) and the
-- per-account Moliboo mascot-progress sync store (M13).
--
-- M12: collection create gains a client idempotency key, the pattern post
-- drafts already use (migration 087, greenfield_post_drafts.idempotency_key).
-- The native create-conflict recovery used to remap a local collection onto
-- a server collection matched by case-insensitive NAME, which can pick the
-- wrong collection; a replayed create with the same key now returns the
-- original collection instead.
--
-- M13: Board layout already syncs per account (migration 012,
-- greenfield_board_layouts), but Moliboo mascot progress (coins, streak,
-- achievements, wardrobe) lived in one global on-device key shared by every
-- account on the device, with no server copy. This table is its per-account
-- server home, shaped exactly like the Board layout store (versioned
-- optimistic-concurrency row per account).

ALTER TABLE greenfield_saved_collections
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS greenfield_saved_collections_owner_idempotency_unique
  ON greenfield_saved_collections (owner_actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS greenfield_mascot_progress (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_mascot_progress TO modula_api, modula_worker;
GRANT SELECT ON greenfield_mascot_progress TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '161')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
