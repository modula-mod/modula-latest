-- SAVED-ITEMS-01: a real first-party backing store for saved items.
--
-- Until now "saved" only existed per type: posts live in post_saves (with
-- soft-delete + collections), and anything else a client wanted to save had
-- no owning table at all — Nodus tools could only use synthetic modules.
-- This table is the generic collection: one row per account + item type +
-- item, with an optional owning context.
--
-- Item types:
-- * post — a social post. item_id is the post UUID; item_context is NULL.
--   The service re-checks the post exists and the actor may save it
--   (same policy as SaveService) before inserting.
-- * module — a registry module. item_id is the module id; item_context is
--   NULL. The service requires a published release for the module.
-- * record — a module record. item_id is the record UUID; item_context is
--   REQUIRED and holds the owning module id, because a record is only
--   addressable inside its module. The service requires the record to
--   exist, belong to the account, and belong to that module.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Unsave is a hard delete: a saved item is a pointer, not content, so
-- there is nothing to retain or restore after removal.

CREATE TABLE greenfield_saved_items (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('post', 'module', 'record')),
  item_id TEXT NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 128),
  item_context TEXT CHECK (item_context IS NULL OR char_length(item_context) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, item_type, item_id)
);
CREATE INDEX greenfield_saved_items_account_idx
  ON greenfield_saved_items(account_id, created_at DESC, id DESC);

REVOKE ALL ON greenfield_saved_items FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_saved_items TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_saved_items TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '114')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
