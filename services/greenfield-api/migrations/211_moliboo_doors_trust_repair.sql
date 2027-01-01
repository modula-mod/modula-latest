-- 211_moliboo_doors_trust_repair (Matei's ideas, Moliboo 1-3): Doors,
-- the Trust Ladder and Repair, as server policy rather than prompt text.
--
-- Doors v1 covers only sources with structured provenance that exist
-- today: goals and care (the greeting's only inputs) and personal_memory
-- (on-device retrieval). There are deliberately no topic doors (health,
-- money, family...): nothing tags a memory with a topic, and a keyword
-- classifier pretending to know would leak exactly what a closed door
-- is meant to protect. Topic doors need tagged claims first.
--
-- Trust is per installed module (the only domain the governed action
-- boundary can actually enforce: record.query / record.create) and has
-- no XP, no score and no purchase path. Levels are only the ones the
-- runtime can tell apart: observe, suggest, draft, approve. A named
-- routine that runs writes unattended is NOT in v1, because the
-- intelligence constitution says a grant never makes a write autonomous;
-- offering the rung before that decision exists would be a fake.
-- Absence of a row is the status quo (approve: writes go through the
-- existing Governor approval), so existing missions do not change.
--
-- Repair records a real governed execution the owner says was wrong.
-- Undo is only ever the reversal that exists: deleting a record.create
-- result that is still at the revision the run created. Prevention is a
-- deterministic rule the boundary enforces (block an exact capability,
-- or demote the module), never a free-text instruction to a model.
-- Audit events are content-free: domains, states, purposes and ids,
-- never memory text, goal titles or record data. A bonded Moliboo is
-- not sold, scored or ranked anywhere in this schema.

CREATE TABLE moliboo_doors (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (domain IN ('goals','care','personal_memory')),
  state TEXT NOT NULL CHECK (state IN ('open','ask_first','never')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, domain)
);

CREATE TABLE moliboo_trust_grants (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  module_id TEXT NOT NULL CHECK (char_length(module_id) BETWEEN 1 AND 200),
  level TEXT NOT NULL CHECK (level IN ('observe','suggest','draft','approve')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, module_id)
);

CREATE TABLE moliboo_prevention_rules (
  rule_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  module_id TEXT NOT NULL CHECK (char_length(module_id) BETWEEN 1 AND 200),
  capability TEXT NOT NULL CHECK (char_length(capability) BETWEEN 1 AND 400),
  repair_id TEXT,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX moliboo_prevention_active_idx
  ON moliboo_prevention_rules(account_id, module_id, capability) WHERE revoked_at IS NULL;

-- A draft-level write lands here instead of in the module. The input is
-- the proposal input the intelligence store already holds, owner-only,
-- and it is applied or discarded by the owner, never by the Moliboo.
CREATE TABLE moliboo_action_drafts (
  draft_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL UNIQUE,
  module_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  capability TEXT NOT NULL,
  input JSONB NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('draft','applied','discarded')),
  applied_record_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  CHECK ((status = 'draft') = (resolved_at IS NULL))
);
CREATE INDEX moliboo_action_drafts_owner_idx
  ON moliboo_action_drafts(account_id, status, created_at DESC);

CREATE TABLE moliboo_repairs (
  repair_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  module_id TEXT,
  family TEXT NOT NULL,
  capability TEXT NOT NULL,
  note TEXT CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  undo_state TEXT NOT NULL CHECK (undo_state IN
    ('available','done','not_applicable','blocked_changed','blocked_permission','already_gone')),
  prevention TEXT CHECK (prevention IS NULL OR prevention IN
    ('block_capability','demote_to_observe','demote_to_draft','none')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, execution_id)
);
CREATE INDEX moliboo_repairs_owner_idx ON moliboo_repairs(account_id, created_at DESC);

CREATE TABLE moliboo_core_events (
  event_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'door.changed','door.evaluated','trust.changed','trust.cleared',
    'draft.created','draft.applied','draft.discarded',
    'repair.created','repair.undone','repair.undo_blocked',
    'prevention.created','prevention.revoked','key.revoked')),
  subject TEXT NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 400),
  from_state TEXT,
  to_state TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX moliboo_core_events_owner_idx
  ON moliboo_core_events(account_id, created_at DESC);

CREATE FUNCTION moliboo_reject_core_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'moliboo core events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER moliboo_core_events_append_only
  BEFORE UPDATE OR DELETE ON moliboo_core_events
  FOR EACH ROW EXECUTE FUNCTION moliboo_reject_core_event_mutation();

REVOKE ALL ON moliboo_doors, moliboo_trust_grants, moliboo_prevention_rules,
  moliboo_action_drafts, moliboo_repairs, moliboo_core_events FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON moliboo_doors, moliboo_trust_grants,
  moliboo_prevention_rules, moliboo_action_drafts, moliboo_repairs TO modula_api;
GRANT SELECT, INSERT ON moliboo_core_events TO modula_api;
GRANT SELECT ON moliboo_doors, moliboo_trust_grants, moliboo_prevention_rules,
  moliboo_action_drafts, moliboo_repairs, moliboo_core_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '211')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
