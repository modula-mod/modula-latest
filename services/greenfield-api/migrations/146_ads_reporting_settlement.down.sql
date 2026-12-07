-- 146_ads_reporting_settlement (down)
--
-- Drops the ad fills and reports tables. Ledger earnings already
-- settled by ad reports are append-only history and are NOT removed
-- by a downgrade (the ledger never deletes entries).

DROP TABLE IF EXISTS greenfield_ad_reports;
DROP TABLE IF EXISTS greenfield_ad_fills;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '145')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
