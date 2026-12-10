-- Intelligence knowledge: evidence, Claims Graph and the AKI knowledge
-- lifecycle (docs/intelligence/claims-graph/CLAIMS_GRAPH.md).
--
-- Claims are first-class, scoped, provenance-carrying records. Built scopes
-- are personal and workspace only; platform and public have no authority
-- model yet and are rejected by the API. Permission delegations are
-- authority records, not knowledge, and have no kind here. Local-only
-- knowledge never reaches this service. Confidence stays NULL: no
-- calibrated method exists, and confidence is not evidence.
--
-- Mission evidence (056 intelligence_evidence, mission-scoped) is untouched;
-- knowledge evidence belongs to one claim, so there is no cross-scope
-- leakage by construction. Claim events are content-free and append-only,
-- with no foreign key on claim_id so the audit survives hard deletion.

CREATE TABLE intelligence_claims (
  claim_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES greenfield_developer_organisations(organisation_id),
  scope TEXT NOT NULL CHECK (scope IN ('personal','workspace')),
  kind TEXT NOT NULL CHECK (kind IN ('user_preference','user_instruction','personal_memory','model_inference','third_party_claim','public_factual')),
  state TEXT NOT NULL CHECK (state IN ('observed','hypothesised','incubating','validated','canonical','quarantined','rejected','superseded','expired')),
  subject TEXT NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  predicate TEXT NOT NULL CHECK (char_length(predicate) BETWEEN 1 AND 200),
  value TEXT NOT NULL CHECK (char_length(value) BETWEEN 1 AND 500),
  polarity TEXT NOT NULL CHECK (polarity IN ('affirm','deny')),
  statement TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 2000),
  subject_key TEXT NOT NULL,
  predicate_key TEXT NOT NULL,
  value_key TEXT NOT NULL,
  privacy_class TEXT NOT NULL CHECK (privacy_class IN ('private','workspace')),
  confidence DOUBLE PRECISION,
  calibration_method TEXT,
  expires_at TIMESTAMPTZ,
  superseded_by_claim_id TEXT REFERENCES intelligence_claims(claim_id) ON DELETE SET NULL,
  canonical_at TIMESTAMPTZ,
  canonical_by_account_id TEXT REFERENCES greenfield_accounts(account_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((scope = 'workspace') = (workspace_id IS NOT NULL)),
  CHECK ((scope = 'personal' AND privacy_class = 'private') OR (scope = 'workspace' AND privacy_class = 'workspace')),
  CHECK (confidence IS NULL AND calibration_method IS NULL)
);
CREATE INDEX intelligence_claims_owner_state_idx ON intelligence_claims(owner_account_id, state, created_at DESC);
CREATE INDEX intelligence_claims_workspace_state_idx ON intelligence_claims(workspace_id, state, created_at DESC) WHERE workspace_id IS NOT NULL;
CREATE INDEX intelligence_claims_personal_contradiction_idx ON intelligence_claims(owner_account_id, subject_key, predicate_key) WHERE scope = 'personal';
CREATE INDEX intelligence_claims_workspace_contradiction_idx ON intelligence_claims(workspace_id, subject_key, predicate_key) WHERE scope = 'workspace';
CREATE INDEX intelligence_claims_expires_idx ON intelligence_claims(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE intelligence_knowledge_evidence (
  evidence_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES intelligence_claims(claim_id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('supports','contradicts')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('user_input','record','document','api','system','derived','third_party')),
  source_id TEXT CHECK (source_id IS NULL OR char_length(source_id) BETWEEN 1 AND 500),
  uri TEXT CHECK (uri IS NULL OR char_length(uri) BETWEEN 1 AND 2000),
  content_hash TEXT CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  captured_at TIMESTAMPTZ NOT NULL,
  captured_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  capture_authority TEXT NOT NULL CHECK (capture_authority IN ('owner','workspace_member','system')),
  provenance BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT CHECK (note IS NULL OR char_length(note) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (source_kind <> 'derived' OR source_id IS NOT NULL OR content_hash IS NOT NULL)
);
CREATE INDEX intelligence_knowledge_evidence_claim_idx ON intelligence_knowledge_evidence(claim_id, created_at);

CREATE TABLE intelligence_claim_relations (
  relation_id TEXT PRIMARY KEY,
  from_claim_id TEXT NOT NULL REFERENCES intelligence_claims(claim_id) ON DELETE CASCADE,
  to_claim_id TEXT NOT NULL REFERENCES intelligence_claims(claim_id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('contradicts','supersedes','challenges')),
  created_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(from_claim_id, to_claim_id, relation),
  CHECK (from_claim_id <> to_claim_id)
);
CREATE INDEX intelligence_claim_relations_from_idx ON intelligence_claim_relations(from_claim_id);
CREATE INDEX intelligence_claim_relations_to_idx ON intelligence_claim_relations(to_claim_id);

CREATE TABLE intelligence_claim_events (
  event_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  workspace_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('claim.observed','claim.evidence_added','claim.assessed','claim.validated','claim.canonical','claim.quarantined','claim.rejected','claim.superseded','claim.expired','claim.challenged','claim.deleted')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','aki','governor','system')),
  actor_account_id TEXT,
  from_state TEXT,
  to_state TEXT,
  reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reason_codes) = 'array'),
  claim_hash TEXT NOT NULL CHECK (claim_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_claim_events_claim_idx ON intelligence_claim_events(claim_id, created_at);

CREATE FUNCTION intelligence_reject_claim_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'intelligence claim events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER intelligence_claim_events_append_only
  BEFORE UPDATE OR DELETE ON intelligence_claim_events
  FOR EACH ROW EXECUTE FUNCTION intelligence_reject_claim_event_mutation();

-- Identical to KNOWLEDGE_TRANSITIONS in packages/intelligence-governance:
-- code and PostgreSQL agree. Canonical is challengeable (back to
-- incubating); rejected, superseded and expired are terminal.
CREATE FUNCTION intelligence_validate_claim_transition() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.state = NEW.state THEN RETURN NEW; END IF;
  IF (OLD.state = 'observed' AND NEW.state IN ('incubating','quarantined','rejected','expired')) OR
     (OLD.state = 'hypothesised' AND NEW.state IN ('incubating','quarantined','rejected','expired')) OR
     (OLD.state = 'incubating' AND NEW.state IN ('validated','quarantined','rejected','expired')) OR
     (OLD.state = 'validated' AND NEW.state IN ('canonical','incubating','quarantined','superseded','expired')) OR
     (OLD.state = 'canonical' AND NEW.state IN ('incubating','quarantined','superseded','expired')) OR
     (OLD.state = 'quarantined' AND NEW.state IN ('incubating','rejected','expired')) THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid intelligence claim transition: % -> %', OLD.state, NEW.state;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER intelligence_claim_transition_guard
  BEFORE UPDATE OF state ON intelligence_claims
  FOR EACH ROW EXECUTE FUNCTION intelligence_validate_claim_transition();

GRANT SELECT, INSERT, UPDATE, DELETE ON
  intelligence_claims, intelligence_knowledge_evidence, intelligence_claim_relations
  TO modula_api, modula_worker;
GRANT SELECT, INSERT ON intelligence_claim_events TO modula_api, modula_worker;
GRANT SELECT ON
  intelligence_claims, intelligence_knowledge_evidence, intelligence_claim_relations,
  intelligence_claim_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '176')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
