-- Circuit Memory service (docs/intelligence/circuit-memory/DEFINITION.md).
--
-- The 056 circuit and revision tables gain the service around them:
-- provenance to missions, claims and the creating person; content-free
-- append-only events; and reuse references at mission granularity. A
-- Circuit revision definition is a retained governed objective template,
-- not executable code and not a stored permission: it carries no inputs,
-- no capability grants, no record contents and no credentials, so it can
-- never carry a permission its owner no longer has. Reuse creates an
-- ordinary draft mission that re-enters GAIA, AKI, the Governor, approval
-- and Command revalidation exactly as any mission does.
--
-- Claim provenance has no foreign key: claims are hard-deletable, and the
-- row keeps only the claim hash captured at citation time. Circuit events
-- have no foreign key on circuit_id so the content-free audit survives
-- hard deletion. Nothing here creates a Circuit from a mission: a
-- successful mission never creates, validates or activates one.

-- Identical to CIRCUIT_TRANSITIONS in packages/intelligence-governance:
-- code and PostgreSQL agree. Deprecated is terminal; quarantined returns
-- only to draft (by adding a revision) or deprecated.
CREATE FUNCTION intelligence_validate_circuit_transition() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.state = NEW.state THEN RETURN NEW; END IF;
  IF (OLD.state = 'draft' AND NEW.state IN ('validating','deprecated','quarantined')) OR
     (OLD.state = 'validating' AND NEW.state IN ('active','draft','quarantined','deprecated')) OR
     (OLD.state = 'active' AND NEW.state IN ('deprecated','quarantined')) OR
     (OLD.state = 'quarantined' AND NEW.state IN ('draft','deprecated')) THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid intelligence circuit transition: % -> %', OLD.state, NEW.state;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER intelligence_circuit_transition_guard
  BEFORE UPDATE OF state ON intelligence_circuits
  FOR EACH ROW EXECUTE FUNCTION intelligence_validate_circuit_transition();

CREATE TABLE intelligence_circuit_provenance (
  provenance_id TEXT PRIMARY KEY,
  circuit_id TEXT NOT NULL REFERENCES intelligence_circuits(circuit_id) ON DELETE CASCADE,
  revision_id TEXT REFERENCES intelligence_circuit_revisions(revision_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mission','claim','user')),
  mission_id TEXT REFERENCES intelligence_missions(mission_id) ON DELETE SET NULL,
  claim_id TEXT CHECK (claim_id IS NULL OR char_length(claim_id) BETWEEN 1 AND 200),
  claim_hash TEXT CHECK (claim_hash IS NULL OR claim_hash ~ '^[0-9a-f]{64}$'),
  note TEXT CHECK (note IS NULL OR char_length(note) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((kind = 'claim') = (claim_id IS NOT NULL)),
  CHECK (kind <> 'user' OR mission_id IS NULL)
);
CREATE INDEX intelligence_circuit_provenance_circuit_idx ON intelligence_circuit_provenance(circuit_id, created_at);

CREATE TABLE intelligence_circuit_events (
  event_id TEXT PRIMARY KEY,
  circuit_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  workspace_id TEXT,
  revision_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('circuit.created','circuit.revision_added','circuit.validating','circuit.validated','circuit.validation_failed','circuit.activated','circuit.deprecated','circuit.quarantined','circuit.reused','circuit.deleted')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','aki','governor','system')),
  actor_account_id TEXT,
  from_state TEXT,
  to_state TEXT,
  reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reason_codes) = 'array'),
  definition_hash TEXT NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_circuit_events_circuit_idx ON intelligence_circuit_events(circuit_id, created_at);

CREATE FUNCTION intelligence_reject_circuit_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'intelligence circuit events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER intelligence_circuit_events_append_only
  BEFORE UPDATE OR DELETE ON intelligence_circuit_events
  FOR EACH ROW EXECUTE FUNCTION intelligence_reject_circuit_event_mutation();

-- CircuitExecutionReference made real at mission granularity: which exact
-- revision produced which ordinary draft mission. Deleting the Circuit
-- deletes the reference; the mission itself is an ordinary mission and
-- stays, governed by the mission rules alone.
CREATE TABLE intelligence_circuit_reuses (
  reuse_id TEXT PRIMARY KEY,
  circuit_id TEXT NOT NULL REFERENCES intelligence_circuits(circuit_id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES intelligence_circuit_revisions(revision_id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES intelligence_missions(mission_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(mission_id)
);
CREATE INDEX intelligence_circuit_reuses_circuit_idx ON intelligence_circuit_reuses(circuit_id, created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  intelligence_circuit_provenance, intelligence_circuit_reuses
  TO modula_api, modula_worker;
GRANT SELECT, INSERT ON intelligence_circuit_events TO modula_api, modula_worker;
GRANT SELECT ON
  intelligence_circuit_provenance, intelligence_circuit_events,
  intelligence_circuit_reuses TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '177')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
