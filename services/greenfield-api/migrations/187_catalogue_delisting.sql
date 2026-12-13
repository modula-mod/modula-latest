-- 187_catalogue_delisting (PROVISIONAL number, parked): reversible,
-- audited delisting of a catalogue row.
--
-- Numbering: 187 is provisional like every other parked post-186 slice;
-- the queue renumbers this file (and schema_version below) before merge.
-- Migrations above 186 are currently blocked by the fenced signing tip
-- test. This migration does not touch, weaken or work around that test,
-- and no signing, publishing or grant path is changed here.
--
-- Why a table, when catalogue_status / audit_events / operational_controls
-- already exist (schema investigation, 2026-12-13, main e4752309):
--   * greenfield_extension_catalogue.catalogue_status is publication
--     state, guarded by the publication-authority triggers (the API role
--     is refused a status change to 'active', so a delisted published row
--     could not be honestly relisted through the API), it has no CHECK
--     vocabulary, manifest.state='planned' overrides it on the registry
--     read, and overwriting it destroys the prior status relisting must
--     restore. Delisting is orthogonal to publication state.
--   * audit_events is an append-mostly log with UPDATE granted and no
--     uniqueness; deriving current visibility from the latest log row is
--     event-sourcing a log that was never designed to be state.
--   * operational_controls is an emergency kill-switch key/value store:
--     no foreign key to the catalogue, no reason, no history, and string
--     key concatenation in every reader.
--   * greenfield_extension_lifecycle_events is per-account installation
--     history; release quarantine cannot act on a placeholder with no
--     release, and delisting is not quarantine in any case.
--
-- Semantics: one row per delisting episode. An episode is active while
-- relisted_at IS NULL. Delisting removes the product from discovery and
-- public catalogue reads and blocks new installs; it is NOT revocation
-- or quarantine, so existing installations, their data, artifacts,
-- updates and private publisher reads are untouched. Relisting closes
-- the episode; history is never deleted (the API role gets no DELETE).
-- The catalogue row itself is never modified or deleted, so fresh
-- databases seed exactly as before (migration 009 is immutable and
-- untouched) and delisting stays explicit operator state per
-- environment. This migration seeds no delisting: applying one is a
-- separate audited operator action after merge, deploy gates and a
-- fresh backup.
-- No sequences (ledger-security sequence-coverage check).

CREATE TABLE greenfield_catalogue_delistings (
  delisting_id TEXT PRIMARY KEY CHECK (delisting_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  extension_id TEXT NOT NULL REFERENCES greenfield_extension_catalogue(extension_id),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  delisted_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  delisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  relist_reason TEXT CHECK (relist_reason IS NULL OR char_length(btrim(relist_reason)) BETWEEN 1 AND 500),
  relisted_by_account_id TEXT REFERENCES greenfield_accounts(account_id),
  relisted_at TIMESTAMPTZ,
  CHECK ((relisted_at IS NULL AND relisted_by_account_id IS NULL AND relist_reason IS NULL)
         OR (relisted_at IS NOT NULL AND relisted_by_account_id IS NOT NULL AND relist_reason IS NOT NULL
             AND relisted_at >= delisted_at))
);

-- At most one active episode per catalogue row, enforced by the database
-- rather than by a read-then-write race in the service.
CREATE UNIQUE INDEX greenfield_catalogue_delistings_one_active
  ON greenfield_catalogue_delistings(extension_id) WHERE relisted_at IS NULL;
CREATE INDEX greenfield_catalogue_delistings_history_idx
  ON greenfield_catalogue_delistings(extension_id, delisted_at DESC);

REVOKE ALL ON greenfield_catalogue_delistings FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_catalogue_delistings TO modula_worker, modula_backup;
-- No DELETE: the audit history cannot be erased through the API role.
GRANT SELECT, INSERT, UPDATE ON greenfield_catalogue_delistings TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
