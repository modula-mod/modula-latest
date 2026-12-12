-- Find 25: creator declarations behind the live Forge checklist, and
-- answer-provenance corrections.
--
-- Forge drafts carried no privacy or licence/copyright declaration at all
-- (codegen emits MIT/first-party unconditionally), so a checklist could
-- only have faked those rows. This table stores what the creator actually
-- declared; the checklist evaluates it server-side and fails a licence
-- that codegen would not honour. Declarations are guidance inputs, not a
-- submission gate and not approval -- wiring them into review is a
-- separate, named decision.
--
-- Corrections attach to one AI execution (whose request ledger already
-- records the content-free context source ids that were provided to the
-- model). A correction is visible only to the execution owner: the ledger
-- does not record a source owner, so no producer is flagged and no private
-- source id crosses accounts. Events are append-only.

CREATE TABLE forge_draft_declarations (
  draft_id TEXT PRIMARY KEY REFERENCES forge_drafts(draft_id) ON DELETE CASCADE,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  collects_data BOOLEAN NOT NULL,
  data_categories JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(data_categories) = 'array'),
  privacy_policy_url TEXT CHECK (privacy_policy_url IS NULL OR privacy_policy_url ~ '^https://'),
  licence_spdx TEXT NOT NULL CHECK (char_length(licence_spdx) BETWEEN 1 AND 60),
  copyright_holder TEXT NOT NULL CHECK (char_length(copyright_holder) BETWEEN 1 AND 200),
  rights_attested BOOLEAN NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ai_answer_corrections (
  correction_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES ai_executions(execution_id) ON DELETE CASCADE,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  source_type TEXT CHECK (source_type IS NULL OR char_length(source_type) BETWEEN 1 AND 120),
  source_id TEXT CHECK (source_id IS NULL OR char_length(source_id) BETWEEN 1 AND 500),
  note TEXT NOT NULL CHECK (char_length(note) BETWEEN 1 AND 2000),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','withdrawn')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((source_type IS NULL) = (source_id IS NULL))
);
CREATE INDEX ai_answer_corrections_execution_idx ON ai_answer_corrections(execution_id, created_at);
CREATE INDEX ai_answer_corrections_owner_idx ON ai_answer_corrections(owner_account_id, state, created_at DESC);

CREATE TABLE ai_answer_correction_events (
  event_id TEXT PRIMARY KEY,
  correction_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('correction.opened','correction.withdrawn')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ai_answer_correction_events_correction_idx ON ai_answer_correction_events(correction_id, created_at);

CREATE FUNCTION ai_reject_correction_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'ai answer correction events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ai_answer_correction_events_append_only
  BEFORE UPDATE OR DELETE ON ai_answer_correction_events
  FOR EACH ROW EXECUTE FUNCTION ai_reject_correction_event_mutation();

GRANT SELECT, INSERT, UPDATE, DELETE ON forge_draft_declarations, ai_answer_corrections TO modula_api, modula_worker;
GRANT SELECT, INSERT ON ai_answer_correction_events TO modula_api, modula_worker;
GRANT SELECT ON forge_draft_declarations, ai_answer_corrections, ai_answer_correction_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '184')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
