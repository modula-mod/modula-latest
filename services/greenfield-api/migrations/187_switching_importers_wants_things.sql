-- 187_switching_importers_wants_things (SWITCHING cluster, Matei's ideas
-- 2026-12-12: Modula 8 importers, 7 Want Board, 9 identities for things).
-- PROVISIONAL NUMBER: main was at 186 when this was written and other
-- clusters are in flight; renumber at merge sequencing.
--
-- Importers: a batch is the provenance (filename as a name, never a path;
-- file hash; parser version; honest counts) and survives undo as a
-- tombstone. Records are account-private, deduplicated by content hash --
-- never by the source file's UID, which a hostile file can reuse. No
-- contacts/calendar/notes domain exists on the server today, so records
-- live in their own library instead of being written into a module behind
-- its back.
--
-- Want Board: demand before supply. One join row per account, counts are
-- COUNTs, a claim expires, and there is no money column of any kind.
--
-- Things: an owner, append-only chain history, private notes that never
-- travel, and a transfer both people agree to. No VIN/plate/serial, no
-- public code, no price: Modula cannot verify those today and must not
-- pretend to.
--
-- No sequences (ledger-security sequence coverage).

CREATE TABLE greenfield_import_batches (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('vcard', 'icalendar', 'csv-notes')),
  source_filename TEXT NOT NULL CHECK (char_length(source_filename) BETWEEN 1 AND 160
    AND source_filename !~ '[/\\]'),
  file_sha256 TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  parser_version TEXT NOT NULL CHECK (char_length(parser_version) BETWEEN 1 AND 60),
  record_count INTEGER NOT NULL CHECK (record_count >= 0),
  skipped_count INTEGER NOT NULL CHECK (skipped_count >= 0),
  duplicate_count INTEGER NOT NULL CHECK (duplicate_count >= 0),
  status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('committed', 'undone')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ,
  CHECK ((status = 'undone') = (undone_at IS NOT NULL))
);
-- The same file twice is the same batch; after an undo it may come back.
CREATE UNIQUE INDEX greenfield_import_batches_file_idx
  ON greenfield_import_batches(account_id, format, file_sha256) WHERE status = 'committed';
CREATE INDEX greenfield_import_batches_account_idx
  ON greenfield_import_batches(account_id, created_at DESC);

CREATE TABLE greenfield_imported_records (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  batch_id TEXT NOT NULL REFERENCES greenfield_import_batches(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('contact', 'event', 'note')),
  source_index INTEGER NOT NULL CHECK (source_index BETWEEN 1 AND 100000),
  source_uid TEXT CHECK (source_uid IS NULL OR char_length(source_uid) BETWEEN 1 AND 200),
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, kind, content_sha256)
);
CREATE INDEX greenfield_imported_records_account_idx
  ON greenfield_imported_records(account_id, created_at DESC);
CREATE INDEX greenfield_imported_records_batch_idx
  ON greenfield_imported_records(batch_id);

CREATE TABLE greenfield_wants (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 4 AND 120),
  description TEXT NOT NULL CHECK (char_length(btrim(description)) BETWEEN 10 AND 2000),
  contribution_type TEXT NOT NULL CHECK (contribution_type IN
    ('module', 'game', 'plugin', 'extension', 'panel', 'other')),
  dedupe_key TEXT NOT NULL CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'closed')),
  claimed_by_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  claimed_at TIMESTAMPTZ,
  claim_expires_at TIMESTAMPTZ,
  forge_draft_id TEXT REFERENCES forge_drafts(draft_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status = 'claimed') = (claimed_by_account_id IS NOT NULL)),
  CHECK ((status = 'claimed') = (claim_expires_at IS NOT NULL))
);
-- One live want per normalised title and type. A closed want may be asked
-- again later, by anyone.
CREATE UNIQUE INDEX greenfield_wants_live_dedupe_idx
  ON greenfield_wants(dedupe_key) WHERE status IN ('open', 'claimed');
CREATE INDEX greenfield_wants_status_idx
  ON greenfield_wants(status, created_at DESC);
CREATE INDEX greenfield_wants_creator_idx
  ON greenfield_wants(creator_account_id, status);

CREATE TABLE greenfield_want_joins (
  want_id TEXT NOT NULL REFERENCES greenfield_wants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (want_id, account_id)
);

CREATE TABLE greenfield_things (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('vehicle', 'caravan', 'bike', 'boat', 'equipment', 'other')),
  label TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 2 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_things_owner_idx
  ON greenfield_things(owner_account_id, created_at DESC);

CREATE TABLE greenfield_thing_history (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  thing_id TEXT NOT NULL REFERENCES greenfield_things(id) ON DELETE CASCADE,
  -- SET NULL, not CASCADE: deleting an account must work, and the chain
  -- entry a buyer relied on must not vanish with the seller's account.
  author_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('note', 'service', 'correction', 'ownership')),
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'chain')),
  body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 2 AND 2000),
  occurred_on DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Ownership is the server's word and always part of the chain.
  CHECK (entry_type <> 'ownership' OR visibility = 'chain')
);
CREATE INDEX greenfield_thing_history_thing_idx
  ON greenfield_thing_history(thing_id, created_at ASC);

-- Chain history is append-only at the database, not only in the service: a
-- seller (or a bug) cannot quietly erase the gearbox entry before a sale.
-- Private entries stay deletable by the service's author-only path, and
-- deleting a whole thing still cascades.
CREATE FUNCTION greenfield_thing_history_append_only() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The one lawful update: the author foreign key going NULL when that
    -- account is deleted. Everything else is a rewrite of history.
    IF NEW.author_account_id IS NULL AND OLD.author_account_id IS NOT NULL
       AND NEW.thing_id = OLD.thing_id AND NEW.entry_type = OLD.entry_type
       AND NEW.visibility = OLD.visibility AND NEW.body = OLD.body
       AND NEW.occurred_on IS NOT DISTINCT FROM OLD.occurred_on
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'thing history is append-only; write a correction entry';
  END IF;
  IF OLD.visibility = 'chain' AND EXISTS (SELECT 1 FROM greenfield_things WHERE id = OLD.thing_id) THEN
    RAISE EXCEPTION 'chain history cannot be deleted; write a correction entry';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_thing_history_append_only
  BEFORE UPDATE OR DELETE ON greenfield_thing_history
  FOR EACH ROW EXECUTE FUNCTION greenfield_thing_history_append_only();

CREATE TABLE greenfield_thing_transfer_offers (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  thing_id TEXT NOT NULL REFERENCES greenfield_things(id) ON DELETE CASCADE,
  from_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  to_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_account_id <> to_account_id)
);
CREATE UNIQUE INDEX greenfield_thing_transfer_pending_idx
  ON greenfield_thing_transfer_offers(thing_id) WHERE status = 'pending';
CREATE INDEX greenfield_thing_transfer_recipient_idx
  ON greenfield_thing_transfer_offers(to_account_id, status, created_at DESC);

REVOKE ALL ON greenfield_import_batches, greenfield_imported_records,
  greenfield_wants, greenfield_want_joins, greenfield_things,
  greenfield_thing_history, greenfield_thing_transfer_offers
  FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_import_batches,
  greenfield_imported_records, greenfield_wants, greenfield_want_joins,
  greenfield_things, greenfield_thing_history, greenfield_thing_transfer_offers
  TO modula_api;
GRANT SELECT ON greenfield_import_batches, greenfield_imported_records,
  greenfield_wants, greenfield_want_joins, greenfield_things,
  greenfield_thing_history, greenfield_thing_transfer_offers
  TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
