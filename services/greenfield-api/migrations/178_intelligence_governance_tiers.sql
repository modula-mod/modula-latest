-- Governance tiers T0-T4 and Governor depth
-- (docs/intelligence/INTELLIGENCE_CONSTITUTION.md, agi/AUTONOMY.md).
--
-- Governor decisions record the risk-based tier and policy version that
-- narrowed them; old rows stay null, honestly pre-tier. T4 is classified
-- and blocked by default: no T4 authority holder exists, and nothing in
-- this schema can create one.
--
-- Persistent objectives are durable, user-owned statements missions can
-- cite: persistence and attribution only, no scheduling, no autonomous
-- pursuit, no background execution. Autonomy grants are the delegation
-- records the knowledge service refuses to store as knowledge, and they
-- can only narrow: exact capabilities, T0 or T1 at most, 1 to 8 steps, a
-- mandatory expiry and revocation. A grant never makes a write, a
-- sensitive read or an unknown action autonomous, and these records are
-- unrelated to signing or publication authorisation. Governance events
-- are content-free and append-only: ids, states, reason codes and a hash,
-- never objective text or capability lists.

ALTER TABLE intelligence_governor_decisions
  ADD COLUMN tier TEXT CHECK (tier IS NULL OR tier IN ('T0','T1','T2','T3','T4')),
  ADD COLUMN policy_version TEXT CHECK (policy_version IS NULL OR char_length(policy_version) BETWEEN 1 AND 64),
  ADD CONSTRAINT intelligence_governor_decisions_tier_policy_pair
    CHECK ((tier IS NULL) = (policy_version IS NULL));

CREATE TABLE intelligence_objectives (
  objective_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES greenfield_developer_organisations(organisation_id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  objective TEXT NOT NULL CHECK (char_length(objective) BETWEEN 1 AND 8000),
  status TEXT NOT NULL CHECK (status IN ('active','paused','completed','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_objectives_owner_status_idx
  ON intelligence_objectives(owner_account_id, status, created_at DESC);

CREATE TABLE intelligence_autonomy_grants (
  grant_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES greenfield_developer_organisations(organisation_id),
  capabilities JSONB NOT NULL CHECK (
    jsonb_typeof(capabilities) = 'array'
    AND jsonb_array_length(capabilities) BETWEEN 1 AND 32
  ),
  max_tier TEXT NOT NULL CHECK (max_tier IN ('T0','T1')),
  max_steps INTEGER NOT NULL CHECK (max_steps BETWEEN 1 AND 8),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX intelligence_autonomy_grants_owner_idx
  ON intelligence_autonomy_grants(owner_account_id, created_at DESC);

-- A mission may cite one objective and one grant. Objectives are
-- attribution, so their removal only clears the citation; grants have no
-- deletion path (revocation is the lifecycle), and SET NULL only keeps
-- account cascade deletion order-safe.
ALTER TABLE intelligence_missions
  ADD COLUMN objective_id TEXT REFERENCES intelligence_objectives(objective_id) ON DELETE SET NULL,
  ADD COLUMN grant_id TEXT REFERENCES intelligence_autonomy_grants(grant_id) ON DELETE SET NULL;
CREATE INDEX intelligence_missions_objective_idx
  ON intelligence_missions(objective_id) WHERE objective_id IS NOT NULL;
CREATE INDEX intelligence_missions_grant_idx
  ON intelligence_missions(grant_id) WHERE grant_id IS NOT NULL;

CREATE TABLE intelligence_governance_events (
  event_id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('objective','autonomy_grant')),
  subject_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  workspace_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('objective.created','objective.updated','autonomy_grant.created','autonomy_grant.revoked')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','system')),
  actor_account_id TEXT,
  from_state TEXT,
  to_state TEXT,
  reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reason_codes) = 'array'),
  subject_hash TEXT NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_governance_events_subject_idx
  ON intelligence_governance_events(subject_kind, subject_id, created_at);

CREATE FUNCTION intelligence_reject_governance_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'intelligence governance events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER intelligence_governance_events_append_only
  BEFORE UPDATE OR DELETE ON intelligence_governance_events
  FOR EACH ROW EXECUTE FUNCTION intelligence_reject_governance_event_mutation();

GRANT SELECT, INSERT, UPDATE, DELETE ON
  intelligence_objectives, intelligence_autonomy_grants
  TO modula_api, modula_worker;
GRANT SELECT, INSERT ON intelligence_governance_events TO modula_api, modula_worker;
GRANT SELECT ON
  intelligence_objectives, intelligence_autonomy_grants,
  intelligence_governance_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '178')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
