-- Down for 179_intelligence_ledger_privacy: drop the tombstones. The
-- Ledger itself was never changed by 179, so nothing else is restored.
-- Dropping tombstones makes previously redacted content readable again,
-- which is why this down exists for migration-cycle verification, not as
-- a privacy operation.
DROP TABLE IF EXISTS intelligence_ledger_tombstones;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '178')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
