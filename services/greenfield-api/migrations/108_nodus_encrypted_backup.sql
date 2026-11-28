-- NODUS-BACKUP-01: opt-in encrypted backup of Nodus memory + conversations.
--
-- Key model (DESIGN.md, ~/workspace/server-extras/nodus-backup/DESIGN.md):
-- one data-encryption key (DEK) per account, derived ON THE CLIENT from the
-- user's Modula password with PBKDF2-HMAC-SHA256(password, key_salt,
-- 600_000 iterations, 32 bytes). Per record: AES-256-GCM, fresh 96-bit
-- nonce, AAD binding the ciphertext to account/kind/clientId/keyVersion.
-- The server stores ciphertext only and has NO decryption path: no key
-- material, no KMS call, no plaintext column anywhere. A random
-- device-only key was rejected: it dies with the phone, which defeats the
-- "lost phone" scenario the backup exists for. No escrow, no recovery by
-- support: if the key is gone, the backup is unrecoverable, by design.
--
-- Design rules, all enforced here and in src/domains/nodus-backup/:
-- * Opt-in is a separate, revocable consent row. No snapshot row can exist
--   without one (FK to the consent row). There is no default, no backfill.
-- * Opt-out deletes every snapshot row and the consent row in one
--   transaction; afterwards the server holds nothing for the account.
-- * What is backed up: filtered memory items (kind=memory, clientId=
--   'memory') and one snapshot per conversation (kind=conversation,
--   clientId=<conversation UUID>). Filtering is enforced client-side
--   before encryption; the server cannot verify it (it cannot read the
--   plaintext - that is the point) and does not pretend otherwise.
-- * Never backed up, ever: knowledge/learning/model files, session or
--   refresh tokens, AppLock verifiers. No such column exists here.
-- * Limits (service-enforced, inside the upsert transaction): 1 MiB per
--   snapshot, 10 MiB per account, 500 snapshots per account.
-- * No sequences (avoids the ledger-security sequence-coverage check).

CREATE TABLE greenfield_nodus_backup_consents (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  key_salt TEXT NOT NULL CHECK (key_salt ~ '^[A-Za-z0-9_-]{22}$'),
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  enabled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_nodus_backup_snapshots (
  snapshot_id TEXT PRIMARY KEY CHECK (snapshot_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_nodus_backup_consents(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('memory', 'conversation')),
  client_id TEXT NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 64),
  ciphertext BYTEA NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 1048576),
  nonce BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  ciphertext_sha256 TEXT NOT NULL CHECK (ciphertext_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size INTEGER NOT NULL CHECK (byte_size = octet_length(ciphertext)),
  client_updated_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, kind, client_id),
  CHECK ((kind = 'memory') = (client_id = 'memory')),
  CHECK ((kind = 'conversation') = (client_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
);
CREATE INDEX greenfield_nodus_backup_snapshots_account_idx
  ON greenfield_nodus_backup_snapshots(account_id, updated_at DESC);

REVOKE ALL ON greenfield_nodus_backup_consents, greenfield_nodus_backup_snapshots FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_nodus_backup_consents, greenfield_nodus_backup_snapshots TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_nodus_backup_consents, greenfield_nodus_backup_snapshots TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '108')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
