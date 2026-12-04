-- GF-D03-01 proposed DDL (NOT a production migration).
--
-- D03 is a proof on a disposable database. This file is the DDL the proof
-- applies there; M2 adopts it as the production migration (renumbered).
-- Do NOT run it against production, and do NOT move it into
-- services/greenfield-api/migrations/ in this PR.
--
-- Tables:
--   federation_outbox_envelopes  — one signed envelope per outbox row.
--   federation_outbox_sequences  — per-aggregate sequence allocation.
--   federation_inbox_applied     — applied envelopes on the receiving side
--                                  (idempotency record; D05 owns delivery).

CREATE TABLE IF NOT EXISTS federation_outbox_envelopes (
  event_id TEXT PRIMARY KEY,
  outbox_event_id TEXT NOT NULL,
  origin_node_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  digest TEXT NOT NULL,
  signature TEXT NOT NULL,
  key_id TEXT NOT NULL,
  expiry TIMESTAMPTZ NOT NULL,
  privacy_classification TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (aggregate_id, sequence)
);

CREATE TABLE IF NOT EXISTS federation_outbox_sequences (
  aggregate_id TEXT PRIMARY KEY,
  next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS federation_inbox_applied (
  event_id TEXT PRIMARY KEY,
  aggregate_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (aggregate_id, sequence)
);
