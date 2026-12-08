-- GF-D05-01 proposed DDL (NOT a production migration).
--
-- D05 is a proof on disposable databases, following the D03-5 pattern.
-- This file is the DDL the proof applies there; M2 adopts it as the
-- production migration (renumbered). Do NOT run it against production,
-- and do NOT move it into services/greenfield-api/migrations/ in this PR.
--
-- Requires packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql
-- (federation_outbox_envelopes, federation_outbox_sequences,
-- federation_inbox_applied) to be applied first.
--
-- Tables:
--   federation_delivery_state   — per-envelope delivery state on the sender
--                                  (pending/delivering/acked/dead, attempts,
--                                  next attempt). One row per envelope.
--   federation_dead_letters     — terminally failed envelopes with reason
--                                  and original frame bytes, retained 30 days
--                                  for audit (D05-11). Never silently dropped.
--   federation_inbox_received   — durably received frames on the receiver
--                                  (received/applied/held), so an acked-but-
--                                  unapplied envelope is never lost.
--   federation_transport_nonces — transport nonces seen by the receiver
--                                  (48h retention); a reused nonce is a
--                                  replay, rejected before verification.

ALTER TABLE federation_outbox_envelopes
  ADD COLUMN IF NOT EXISTS payload_digest TEXT,
  ADD COLUMN IF NOT EXISTS payload_signature TEXT;

CREATE TABLE IF NOT EXISTS federation_delivery_state (
  event_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'acked', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- H3: delivery lease. claimDue stamps lease_expires_at; reapStaleDeliveries
-- requeues or dead-letters claims whose lease expired (crashed worker).
ALTER TABLE federation_delivery_state
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS federation_dead_letters (
  event_id TEXT PRIMARY KEY,
  origin_node_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL,
  original_frame JSONB NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS federation_inbox_received (
  event_id TEXT PRIMARY KEY,
  origin_node_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  envelope JSONB NOT NULL,
  payload JSONB NOT NULL,
  payload_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received', 'applied', 'held')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (aggregate_id, sequence)
);

CREATE TABLE IF NOT EXISTS federation_transport_nonces (
  nonce TEXT PRIMARY KEY,
  peer_node_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS federation_transport_nonces_expires_idx
  ON federation_transport_nonces (expires_at);
