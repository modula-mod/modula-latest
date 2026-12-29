-- 203_money_anchors (down)
--
-- Drops the Money x DIMON anchor table and restores schema version
-- 202. Anchor rows are tamper-evidence records for Money events:
-- dropping them loses the Greenfield-side hash chain (any digests
-- already anchored on the DIMON devnet remain on-chain but become
-- unverifiable against Greenfield records). The Money mirror tables
-- (migration 147) and the creator ledger (migration 063) are NOT
-- touched by this rollback.

DROP TABLE IF EXISTS greenfield_money_anchors;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '202')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
