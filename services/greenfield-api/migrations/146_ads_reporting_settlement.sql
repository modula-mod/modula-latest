-- 146_ads_reporting_settlement
--
-- Ads inside contributions (Monetisation Programme §2.2/2.3, Phase M3).
--
-- The platform ad bridge serves declared slots only. A fill is the
-- bridge's reservation to show one ad in one declared slot; a report is
-- the client's impression/click for that fill. Settlement is the
-- publisher's 70% share of the fill's value (D-A1, 70% creator /
-- 30% Modula), written into the append-only creator ledger
-- (greenfield_creator_ledger_entries, migration 063) with source 'ad'
-- and the report id as source_reference, so a replayed report settles
-- once (the ledger's UNIQUE (source, source_reference)).
--
-- Number: 146 is the next free number at branch time (main tip 145,
-- M1). P8 also holds 146 on its branch; if 146 is taken on main at
-- merge time, renumber per the established merge-order pass.
--
-- No signing dependency: ad settlement is a ledger write, not a
-- signing grant — it deliberately does not touch the signing
-- issuance path (§9).

CREATE TABLE IF NOT EXISTS greenfield_ad_fills (
  fill_id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES greenfield_module_releases(release_id),
  publisher_id TEXT NOT NULL REFERENCES greenfield_publishers(publisher_id),
  slot_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('banner', 'interstitial', 'rewarded')),
  campaign_id TEXT NOT NULL,
  creative JSONB NOT NULL,
  value_impression_minor BIGINT NOT NULL CHECK (value_impression_minor >= 0),
  value_click_minor BIGINT NOT NULL CHECK (value_click_minor >= 0),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS greenfield_ad_fills_module_slot_idx ON greenfield_ad_fills (module_id, slot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS greenfield_ad_fills_account_idx ON greenfield_ad_fills (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS greenfield_ad_reports (
  report_id TEXT PRIMARY KEY,
  fill_id TEXT NOT NULL REFERENCES greenfield_ad_fills(fill_id),
  module_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('impression', 'click')),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  gross_minor BIGINT NOT NULL CHECK (gross_minor >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  settlement_status TEXT NOT NULL CHECK (settlement_status IN ('settled', 'skipped')),
  settlement_reason TEXT,
  earning_minor BIGINT NOT NULL DEFAULT 0 CHECK (earning_minor >= 0),
  publisher_account_id TEXT REFERENCES greenfield_accounts(account_id),
  reported_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One report per fill + event + viewer: a replayed report returns
  -- the original instead of settling twice.
  UNIQUE (fill_id, event, account_id)
);
CREATE INDEX IF NOT EXISTS greenfield_ad_reports_module_idx ON greenfield_ad_reports (module_id, reported_at DESC);
CREATE INDEX IF NOT EXISTS greenfield_ad_reports_publisher_idx ON greenfield_ad_reports (publisher_account_id, reported_at DESC);

GRANT SELECT ON greenfield_ad_fills TO modula_api, modula_backup;
GRANT SELECT ON greenfield_ad_reports TO modula_api, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '146')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
