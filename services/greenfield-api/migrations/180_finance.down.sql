-- Rollback for 180_finance: drop the six Finance tables (children first)
-- and restore schema version 179. Bookkeeping exists only from migration
-- 180 onward, so nothing needs converting back. The creator ledger is
-- untouched — Finance never wrote it.

DROP TABLE IF EXISTS greenfield_finance_invoice_shares;
DROP TABLE IF EXISTS greenfield_finance_invoice_payments;
DROP TABLE IF EXISTS greenfield_finance_invoice_lines;
DROP TABLE IF EXISTS greenfield_finance_invoices;
DROP TABLE IF EXISTS greenfield_finance_entries;
DROP TABLE IF EXISTS greenfield_finance_settings;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '179')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
