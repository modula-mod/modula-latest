-- 180_finance: Modula Finance bookkeeping (first-party domain, not a bank).
--
-- Creators first + bookkeeping: the account's own manual income/expense
-- records, invoices the account issues to its clients, and manual records
-- of payments the account says it received. Creator earnings stay in the
-- existing append-only creator ledger (migration 063) — Finance reads it,
-- never writes it. Nothing here holds funds, moves money, collects an
-- invoice, connects a bank, or issues a card; a manual record is a record
-- of what the person says happened, labelled manual on the wire.
--
-- Money rules: integer minor units everywhere, currency always explicit,
-- no conversion ever (every total is per-currency). Bookkeeping dates are
-- DATE-only so no timezone can drift them. Invoice totals and status are
-- DERIVED in the service (sent invoices are frozen, so derivation cannot
-- drift); only draft|sent|void is stored. No sequences: invoice numbers
-- come from the settings row under a per-account advisory lock.
--
-- The shares table lands here so invoice sharing needs no second
-- migration, but no sharing route ships in this slice: the public,
-- unauthenticated surface gets its own security-reviewable PR. Token
-- hashes only, never a plaintext token.
--
-- Atlas: R-finance-shares / R-finance in
-- tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_finance_settings (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id),
  default_currency TEXT CHECK (default_currency IS NULL OR default_currency ~ '^[A-Z]{3}$'),
  business_name TEXT CHECK (business_name IS NULL OR char_length(business_name) <= 120),
  business_email TEXT CHECK (business_email IS NULL OR char_length(business_email) <= 200),
  business_address TEXT CHECK (business_address IS NULL OR char_length(business_address) <= 500),
  tax_id TEXT CHECK (tax_id IS NULL OR char_length(tax_id) <= 60),
  invoice_prefix TEXT NOT NULL DEFAULT 'INV-'
    CHECK (invoice_prefix ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,11}$'),
  next_invoice_number INTEGER NOT NULL DEFAULT 1 CHECK (next_invoice_number > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_finance_entries (
  entry_id TEXT PRIMARY KEY,                   -- 'fin_' || uuid, service-minted
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  idempotency_key TEXT,
  idempotency_payload_hash TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 100000000),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_on DATE NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  counterparty TEXT CHECK (counterparty IS NULL OR char_length(counterparty) <= 120),
  category TEXT CHECK (category IS NULL OR char_length(category) <= 40),
  note TEXT CHECK (note IS NULL OR char_length(note) <= 500),
  receipt_attachment_id TEXT REFERENCES attachments(attachment_id),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX greenfield_finance_entries_idempotency_unique
  ON greenfield_finance_entries (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX greenfield_finance_entries_receipt_unique
  ON greenfield_finance_entries (receipt_attachment_id)
  WHERE receipt_attachment_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX greenfield_finance_entries_account_idx
  ON greenfield_finance_entries (account_id, occurred_on DESC, entry_id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_finance_invoices (
  invoice_id TEXT PRIMARY KEY,                 -- 'inv_' || uuid, service-minted
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  idempotency_key TEXT,
  idempotency_payload_hash TEXT,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','sent','void')),
  invoice_number TEXT CHECK (invoice_number IS NULL OR char_length(invoice_number) BETWEEN 1 AND 40),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  client_name TEXT NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 120),
  client_email TEXT CHECK (client_email IS NULL OR char_length(client_email) <= 200),
  client_address TEXT CHECK (client_address IS NULL OR char_length(client_address) <= 500),
  issue_date DATE,
  due_date DATE,
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  discount_minor BIGINT NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 1000),
  internal_note TEXT CHECK (internal_note IS NULL OR char_length(internal_note) <= 500),
  issuer_json JSONB,
  sent_at TIMESTAMPTZ,
  voided_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  -- A sent invoice always carries its number and send stamp; a draft
  -- never does. Void is deliberately unconstrained here: a voided draft
  -- has no number, a voided sent invoice keeps its number forever.
  CHECK (state <> 'sent' OR (invoice_number IS NOT NULL AND sent_at IS NOT NULL)),
  CHECK (state <> 'draft' OR invoice_number IS NULL)
);

CREATE UNIQUE INDEX greenfield_finance_invoices_idempotency_unique
  ON greenfield_finance_invoices (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX greenfield_finance_invoices_number_unique
  ON greenfield_finance_invoices (account_id, invoice_number)
  WHERE invoice_number IS NOT NULL;
CREATE INDEX greenfield_finance_invoices_account_state_idx
  ON greenfield_finance_invoices (account_id, state, due_date)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_finance_invoices_account_list_idx
  ON greenfield_finance_invoices (account_id, updated_at DESC, invoice_id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_finance_invoice_lines (
  line_id TEXT PRIMARY KEY,                    -- 'inl_' || uuid, service-minted
  invoice_id TEXT NOT NULL REFERENCES greenfield_finance_invoices(invoice_id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  description TEXT NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  -- 1.5 units = 1500. No floats anywhere near money.
  quantity_thousandths INTEGER NOT NULL CHECK (quantity_thousandths > 0 AND quantity_thousandths <= 1000000),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0 AND unit_price_minor <= 100000000),
  UNIQUE (invoice_id, sort_order)
);

CREATE TABLE greenfield_finance_invoice_payments (
  payment_id TEXT PRIMARY KEY,                 -- 'inp_' || uuid, service-minted
  invoice_id TEXT NOT NULL REFERENCES greenfield_finance_invoices(invoice_id) ON DELETE CASCADE,
  -- Denormalised so activity and isolation queries stay account-scoped
  -- in SQL without trusting a join to do the fencing.
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  idempotency_key TEXT,
  idempotency_payload_hash TEXT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  paid_on DATE NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('bank_transfer','cash','card','other')),
  reference TEXT CHECK (reference IS NULL OR char_length(reference) <= 120),
  voided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX greenfield_finance_invoice_payments_idempotency_unique
  ON greenfield_finance_invoice_payments (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX greenfield_finance_invoice_payments_invoice_idx
  ON greenfield_finance_invoice_payments (invoice_id, created_at);
CREATE INDEX greenfield_finance_invoice_payments_account_idx
  ON greenfield_finance_invoice_payments (account_id, paid_on DESC, payment_id DESC)
  WHERE voided_at IS NULL;

-- Invoice share links. Table only in this slice (see header): a 32-byte
-- token is shown once by the sharing PR and only its SHA-256 lands here.
CREATE TABLE greenfield_finance_invoice_shares (
  share_id TEXT PRIMARY KEY,                   -- 'ins_' || uuid, service-minted
  invoice_id TEXT NOT NULL REFERENCES greenfield_finance_invoices(invoice_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_viewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX greenfield_finance_invoice_shares_live_unique
  ON greenfield_finance_invoice_shares (invoice_id)
  WHERE revoked_at IS NULL;

REVOKE ALL ON greenfield_finance_settings, greenfield_finance_entries,
  greenfield_finance_invoices, greenfield_finance_invoice_lines,
  greenfield_finance_invoice_payments, greenfield_finance_invoice_shares
  FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_finance_settings,
  greenfield_finance_entries, greenfield_finance_invoices,
  greenfield_finance_invoice_lines, greenfield_finance_invoice_payments,
  greenfield_finance_invoice_shares TO modula_api;
-- No worker sweep exists in v1, so the worker reads only.
GRANT SELECT ON greenfield_finance_settings, greenfield_finance_entries,
  greenfield_finance_invoices, greenfield_finance_invoice_lines,
  greenfield_finance_invoice_payments, greenfield_finance_invoice_shares
  TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '180')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
