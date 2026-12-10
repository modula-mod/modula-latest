-- Ledger privacy: tombstones and read redaction
-- (docs/intelligence/runtime/LEDGER.md).
--
-- The 056 Ledger stays append-only. This migration does not weaken its
-- trigger, grant UPDATE or DELETE on it, or rewrite any history. A
-- tombstone records that one terminal mission's private content must stop
-- being served at every API read path, while the fact and authority of
-- what happened (ids, types, timestamps, actors, verdicts, risks, tiers,
-- checks and reason codes, evidence kinds and hashes) remain accountable.
--
-- Honest limit: this is logical redaction, not physical or cryptographic
-- erasure. The stored rows remain, access-controlled and append-only;
-- physical erasure, per-mission keys, backup interaction and legal-hold
-- rules are required design work. The retention reason exists in schema
-- only: no sweep runs and no retention period is invented here, because
-- retention periods are a legal and founder decision.
--
-- mission_id is plain text with no foreign key, so account or mission
-- cascade order can never surprise the tombstone; the service checks the
-- mission, its owner and its terminal status under the mission row lock.
-- The API and worker roles get SELECT and INSERT only: a tombstone cannot
-- be edited or withdrawn through the application roles.

CREATE TABLE intelligence_ledger_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL CHECK (char_length(mission_id) BETWEEN 1 AND 200),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('mission_payloads')),
  reason TEXT NOT NULL CHECK (reason IN ('user_erasure','retention')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (mission_id, scope)
);
CREATE INDEX intelligence_ledger_tombstones_owner_idx
  ON intelligence_ledger_tombstones(owner_account_id, created_at DESC);

GRANT SELECT, INSERT ON intelligence_ledger_tombstones TO modula_api, modula_worker;
GRANT SELECT ON intelligence_ledger_tombstones TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '179')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
