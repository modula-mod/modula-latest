-- GF-D06-01 proposed DDL (NOT a production migration).
--
-- D06 is a proof on disposable databases, following the D03-5 pattern.
-- This file is the DDL the proof applies there; M2 adopts it as the
-- production migration (renumbered). Do NOT run it against production,
-- and do NOT move it into services/greenfield-api/migrations/ in this PR.
--
-- Tables:
--   greenfield_directory_records            — one row per node: the 14 D04
--     fields, the D06 quarantine fields, and the full signed manifest.
--   greenfield_directory_transitions        — every lifecycle transition
--     with timestamp + reason + actor; enumerable by an operator (AC3).
--     Outlives the record (lapsed nodes stay enumerable).
--   greenfield_directory_tombstones         — retired node_ids, never
--     reused, never re-registered; last-known record for fail-closed reads.
--   greenfield_directory_trust_roots        — Master trust roots (public
--     keys only, never private keys): active + retired-with-grace (U7).
--   greenfield_directory_trust_root_documents — published trust-root
--     documents, Master-signed (U7).
--   greenfield_directory_rollovers          — Master rollover statements,
--     signed by the OLD key naming the new key (U7).
--   greenfield_directory_rotations          — NODE_IDENTITY rotation
--     ceremony records (U8): signed by the OLD key, proof-of-possession
--     of the new key verified before storage.
--   greenfield_directory_challenges         — proof-of-possession nonce
--     challenges (10-minute TTL, single-use).
--   greenfield_directory_submissions        — registration submission
--     attempts per operator identity (U11 rate limit); 24h retention.
--   greenfield_directory_certifications     — certification checklist
--     evidence per node (D04 §5).
--   greenfield_directory_retirements        — retirement records: signed
--     account attestation + emergency-plan reference + operator
--     confirmation (U13 fallback).
--   greenfield_directory_documents          — published Master-signed
--     record-set documents (D04 §1).
--
-- Atlas: these tables are classified when M2 adopts the DDL as a
-- migration; see packages/greenfield-directory/README.md ("Atlas
-- classification") for the exact rules. The atlas enumerates tables from
-- services/greenfield-api/migrations only, so this proof DDL does not
-- trip the --check today — the entries must exist before M2 lands.

CREATE TABLE IF NOT EXISTS greenfield_directory_records (
  node_id TEXT PRIMARY KEY,
  short_name TEXT NOT NULL UNIQUE,
  manifest_digest TEXT NOT NULL,
  manifest_expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'certified', 'suspended', 'quarantined', 'revoked', 'retired')),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('unverified', 'certified')),
  operator JSONB NOT NULL,
  api_base_url TEXT NOT NULL,
  capabilities JSONB NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL,
  certified_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  retired_at TIMESTAMPTZ,
  record_expires_at TIMESTAMPTZ NOT NULL,
  quarantined_at TIMESTAMPTZ,
  quarantine_reason TEXT,
  quarantined_by TEXT,
  status_before_quarantine TEXT CHECK (status_before_quarantine IS NULL OR status_before_quarantine IN ('pending', 'certified', 'suspended', 'quarantined', 'revoked', 'retired')),
  manifest JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_records_status_idx
  ON greenfield_directory_records (status);
CREATE INDEX IF NOT EXISTS greenfield_directory_records_expires_idx
  ON greenfield_directory_records (record_expires_at);

CREATE TABLE IF NOT EXISTS greenfield_directory_transitions (
  id UUID PRIMARY KEY,
  seq BIGSERIAL NOT NULL,
  node_id TEXT NOT NULL,
  from_status TEXT CHECK (from_status IS NULL OR from_status IN ('pending', 'certified', 'suspended', 'quarantined', 'revoked', 'retired', 'lapsed')),
  to_status TEXT NOT NULL CHECK (to_status IN ('pending', 'certified', 'suspended', 'quarantined', 'revoked', 'retired', 'lapsed')),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_transitions_node_idx
  ON greenfield_directory_transitions (node_id, created_at);

CREATE TABLE IF NOT EXISTS greenfield_directory_tombstones (
  node_id TEXT PRIMARY KEY,
  retired_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL,
  last_known_record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS greenfield_directory_trust_roots (
  key_id TEXT PRIMARY KEY,
  public_key_der_base64 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'retired')),
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS greenfield_directory_trust_root_documents (
  id UUID PRIMARY KEY,
  document JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_trust_root_documents_issued_idx
  ON greenfield_directory_trust_root_documents (issued_at DESC);

CREATE TABLE IF NOT EXISTS greenfield_directory_rollovers (
  id UUID PRIMARY KEY,
  old_key_id TEXT NOT NULL,
  new_key_id TEXT NOT NULL UNIQUE,
  new_public_key_der_base64 TEXT NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL,
  signature TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS greenfield_directory_rotations (
  id UUID PRIMARY KEY,
  node_id TEXT NOT NULL,
  old_key_id TEXT NOT NULL,
  new_key_id TEXT NOT NULL,
  new_key JSONB NOT NULL,
  rotated_at TIMESTAMPTZ NOT NULL,
  signature TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (node_id, new_key_id)
);
CREATE INDEX IF NOT EXISTS greenfield_directory_rotations_node_idx
  ON greenfield_directory_rotations (node_id, rotated_at);

CREATE TABLE IF NOT EXISTS greenfield_directory_challenges (
  nonce TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  short_name TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  manifest JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_challenges_expires_idx
  ON greenfield_directory_challenges (expires_at);

CREATE TABLE IF NOT EXISTS greenfield_directory_submissions (
  id UUID PRIMARY KEY,
  operator_identity TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_submissions_identity_idx
  ON greenfield_directory_submissions (operator_identity, submitted_at);

CREATE TABLE IF NOT EXISTS greenfield_directory_certifications (
  node_id TEXT PRIMARY KEY,
  checklist JSONB NOT NULL,
  certified_by TEXT NOT NULL,
  certified_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS greenfield_directory_retirements (
  node_id TEXT PRIMARY KEY,
  attested_account_count INTEGER NOT NULL CHECK (attested_account_count >= 0),
  attestation JSONB NOT NULL,
  emergency_plan_id TEXT,
  operator_confirmation JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS greenfield_directory_documents (
  id UUID PRIMARY KEY,
  document JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_directory_documents_issued_idx
  ON greenfield_directory_documents (issued_at DESC);
