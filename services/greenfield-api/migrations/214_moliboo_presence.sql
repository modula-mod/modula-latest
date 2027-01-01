-- Matei's ideas 4-8 (2026-12-12), server first slice. Provisional number:
-- parallel clusters may also claim 187; renumber at merge time.
-- Stillness/Quiet Company state, Communication Passport, Our Dictionary.
-- Keys on the Ring reuses greenfield_module_permission_states (no parallel
-- grant store) and only adds last_used_at, stamped when a permission is
-- actually enforced for a module service call.
-- No diagnosis, no therapy claim, no guilt/decay column exists here.

CREATE TABLE greenfield_moliboo_presence_state (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  last_active_at TIMESTAMPTZ,
  quiet_started_at TIMESTAMPTZ,
  quiet_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((quiet_started_at IS NULL) = (quiet_until IS NULL)),
  CHECK (quiet_until IS NULL OR quiet_until > quiet_started_at)
);

CREATE TABLE greenfield_moliboo_communication_passport (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'system' CHECK (language IN ('system','en','ro','ro-en')),
  plain_language BOOLEAN NOT NULL DEFAULT FALSE,
  pace TEXT NOT NULL DEFAULT 'normal' CHECK (pace IN ('slow','normal','fast')),
  verbosity TEXT NOT NULL DEFAULT 'normal' CHECK (verbosity IN ('brief','normal','detailed')),
  captions TEXT NOT NULL DEFAULT 'on-request' CHECK (captions IN ('always','on-request','off')),
  humour TEXT NOT NULL DEFAULT 'gentle' CHECK (humour IN ('off','gentle','playful')),
  literal_first BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Private by construction: there is no visibility column and no route that
-- reads another account's entries. use_in_chat is the only opt-in, and it
-- only lets the owner's own Moliboo fragment carry the entry.
CREATE TABLE greenfield_moliboo_dictionary_entries (
  entry_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  term TEXT NOT NULL CHECK (char_length(term) BETWEEN 1 AND 80),
  meaning TEXT NOT NULL CHECK (char_length(meaning) BETWEEN 1 AND 400),
  note TEXT CHECK (note IS NULL OR char_length(note) <= 400),
  use_in_chat BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX greenfield_moliboo_dictionary_term_idx
  ON greenfield_moliboo_dictionary_entries(account_id, lower(term));
CREATE INDEX greenfield_moliboo_dictionary_account_idx
  ON greenfield_moliboo_dictionary_entries(account_id, updated_at DESC);

ALTER TABLE greenfield_module_permission_states ADD COLUMN last_used_at TIMESTAMPTZ;

REVOKE ALL ON greenfield_moliboo_presence_state, greenfield_moliboo_communication_passport, greenfield_moliboo_dictionary_entries FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_moliboo_presence_state, greenfield_moliboo_communication_passport, greenfield_moliboo_dictionary_entries TO modula_api;
GRANT SELECT ON greenfield_moliboo_presence_state, greenfield_moliboo_communication_passport, greenfield_moliboo_dictionary_entries TO modula_worker, modula_backup;

-- Push dispatch needs only the account, deadline and care decision.
GRANT SELECT (account_id, quiet_until) ON greenfield_moliboo_presence_state TO modula_worker;
GRANT SELECT (account_id, domain, state) ON moliboo_doors TO modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '214')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
