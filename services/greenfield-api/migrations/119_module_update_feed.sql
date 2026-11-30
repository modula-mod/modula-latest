-- MODULE-UPDATE-FEED-01: per-account "what's new" read markers for installed modules.
--
-- Feed entries themselves are DERIVED, not stored: a feed entry is a published
-- release newer than the version an account has installed. The publish flow is
-- untouched (no fan-out write at publish time); this table only records which
-- derived entries the account has marked read, so the feed is always computed
-- from current release rows. Marking an entry read is an idempotent insert;
-- uninstalling a module, or a release leaving the published state, simply
-- stops producing the entry (its read row, if any, is reaped by the FKs).
-- No sequences (avoids the ledger-security sequence-coverage check).

CREATE TABLE greenfield_module_update_feed_reads (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES greenfield_module_releases(release_id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, release_id)
);
CREATE INDEX greenfield_module_update_feed_reads_account_idx
  ON greenfield_module_update_feed_reads(account_id, read_at DESC);

REVOKE ALL ON greenfield_module_update_feed_reads FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_module_update_feed_reads TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_module_update_feed_reads TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '119')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
