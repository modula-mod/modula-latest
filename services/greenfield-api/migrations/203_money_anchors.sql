-- 203_money_anchors: modula Money x DIMON anchor records.
--
-- PROVISIONAL NUMBER: 203 was the next free number at branch time
-- (main's migration tip is 202, head ad34aafa). Renumber at merge if
-- another 203 lands first — the standing convention for provisional
-- migrations in this repo.
--
-- Design: ~/workspace/modula-money-1217/LINKAGE-DESIGN.md
-- (modula Money x Cordon x DIMON linkage, 2026-12-29).
--
-- One row per FINAL Money event (creator.tip-settled,
-- creator.tip-refunded, creator.gift-settled, creator.gift-refunded,
-- creator.payout-completed, creator.payout-failed). The row is written
-- by MoneyAnchorRecorder inside the SAME transaction that settles /
-- refunds / completes the event (outbox pattern), gated by
-- MODULA_MONEY_ANCHOR_ENABLED (default false — flag off writes no
-- rows and changes no behaviour).
--
-- `record` is the Canonical Money Anchor Record v1 (JSONB copy of the
-- exact canonical bytes); `event_hash` is SHA-256 of those bytes and
-- `prev_hash` chains each record to the previous one (the literal
-- GENESIS for the first row), so rewriting any earlier mirror row
-- breaks every later record's chain. Only the digest and a
-- `cordon-anchor:money-...` label ever go on-chain (via the DIMON
-- anchor transport); no amounts, account ids or provider references
-- leave Greenfield — account ids appear inside `record` only as
-- SHA-256 commitments.
--
-- MoneyAnchorSubmitter drains status='pending' rows, anchors the
-- digest on the DIMON devnet and stores the receipt fields
-- (dimon_chain_id / dimon_asset_id / dimon_tx_hash / dimon_height),
-- moving the row to 'confirmed'. Transport failures increment
-- `attempts` and set `last_error`; the row stays 'pending' until the
-- bounded retry count is reached, then moves to 'failed'. Rows are
-- append-only: never deleted; only status/receipt fields move.
--
-- No sequences. Reversible: the down migration drops the table and
-- the chain falls back to 202.

CREATE TABLE greenfield_money_anchors (
  anchor_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 80),
  aggregate_type TEXT NOT NULL CHECK (length(aggregate_type) BETWEEN 1 AND 80),
  aggregate_id TEXT NOT NULL CHECK (length(aggregate_id) BETWEEN 1 AND 200),
  event_hash TEXT NOT NULL UNIQUE CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  prev_hash TEXT NOT NULL CHECK (prev_hash = 'GENESIS' OR prev_hash ~ '^[0-9a-f]{64}$'),
  record JSONB NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
  dimon_chain_id TEXT,
  dimon_asset_id TEXT,
  dimon_tx_hash TEXT,
  dimon_height BIGINT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_money_anchors_status_idx
  ON greenfield_money_anchors (status, created_at ASC);

CREATE INDEX greenfield_money_anchors_aggregate_idx
  ON greenfield_money_anchors (aggregate_type, aggregate_id, created_at DESC);

REVOKE ALL ON greenfield_money_anchors FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_money_anchors TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_money_anchors TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '203')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
