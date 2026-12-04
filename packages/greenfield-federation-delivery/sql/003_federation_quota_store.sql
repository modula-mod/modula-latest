-- GF-D06-01 proof DDL (NOT a production migration).
--
-- D06 is a proof on disposable databases, following the D03-5 pattern.
-- This file is the DDL the proof applies there; M2 adopts it as the
-- production migration (renumbered). Do NOT run it against production,
-- and do NOT move it into services/greenfield-api/migrations/ in this PR.
--
-- Requires packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql
-- and packages/greenfield-federation-delivery/sql/002_federation_delivery.sql
-- to be applied first.
--
-- Tables:
--   federation_quota_buckets — durable per-peer token buckets (D06, AC8;
--     decisions U9/U10). One row per (scope, peer node id); `sender` is
--     the delivery engine's send budget, `receiver` the inbox's receive
--     budget. Buckets expire after 24h of inactivity and are swept by the
--     reaper in src/quota-store.ts (nonce-store pattern). Transport
--     nonces stay in federation_transport_nonces (48h) — they are NOT
--     moved here.
--   federation_authority_verifications — audit rows for the
--     verifyBeforeAuthorityEvent() choke point (D06, decision U12): one
--     row per authority-changing-event decision, carrying the fresh
--     record's digest (manifest_digest) and the fresh directory
--     document's digest, so a verifier can prove it re-fetched.

CREATE TABLE IF NOT EXISTS federation_quota_buckets (
  scope TEXT NOT NULL CHECK (scope IN ('sender', 'receiver')),
  peer_node_id TEXT NOT NULL,
  tokens DOUBLE PRECISION NOT NULL CHECK (tokens >= 0),
  capacity DOUBLE PRECISION NOT NULL CHECK (capacity >= 1),
  refill_per_second DOUBLE PRECISION NOT NULL CHECK (refill_per_second >= 0),
  last_refill_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, peer_node_id)
);
CREATE INDEX IF NOT EXISTS federation_quota_buckets_last_seen_idx
  ON federation_quota_buckets (last_seen_at);

CREATE TABLE IF NOT EXISTS federation_authority_verifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('cutover', 'delegation-acceptance', 'fencing')),
  subject_node_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allowed', 'denied')),
  reason TEXT,
  record_digest TEXT,
  directory_digest TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS federation_authority_verifications_event_idx
  ON federation_authority_verifications (event_id);
