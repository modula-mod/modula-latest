-- NODUS-KAIZEN-01: self-evolving Nodus — the Kaizen loop, server side.
--
-- Nodus learns from the user on-device (corrections stick, patterns get
-- spotted, memory deepens, persona grows). The server side captures friction
-- (wrong answers, corrections, repeated questions, abstentions) from the
-- device and the Ledger, classifies it deterministically, and PROPOSES
-- improvements. The user approves them; Nodus never rewrites itself behind
-- the user's back.
--
-- Hard lines, enforced here and in src/intelligence/kaizen/:
-- * No autonomous retraining. A dataset candidate's only status in v1 is
--   'pending_review'. No training, evaluation, or promotion path exists.
-- * No autonomous code / policy / prompt changes. The only prompt-adjacent
--   effect is a bounded persona-guidance string (1-400 chars) the user
--   approved, applied per-conversation on the device.
-- * Local-first privacy. The three consent switches default OFF; absent
--   settings row means all off. The server stores no raw prompt/answer
--   text: friction events carry hashes, counts, and only user-approved
--   short texts (corrected text, guidance text, memory candidates).
-- * The GAI-01 Ledger is never written to by Kaizen (Ledger events are
--   mission-scoped; Kaizen is not a mission actor). Kaizen keeps its own
--   append-only audit table (nodus_kaizen_proposal_events) and links a
--   mission_id on friction events only as a correlation when the answer
--   happened inside a governed mission.
--
-- Design note: docs/nodus/KAIZEN.md. Native contract: same file.

CREATE TABLE nodus_kaizen_settings (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  friction_sharing BOOLEAN NOT NULL DEFAULT FALSE,
  server_memory_sync BOOLEAN NOT NULL DEFAULT FALSE,
  dataset_sharing BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE nodus_kaizen_friction_events (
  event_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('wrong_answer', 'correction', 'repeated_question', 'abstention', 'rating', 'guidance_request')),
  signal_key TEXT,
  interaction_id TEXT,
  question_hash TEXT CHECK (question_hash IS NULL OR question_hash ~ '^[0-9a-f]{64}$'),
  confidence_band TEXT CHECK (confidence_band IS NULL OR confidence_band IN ('low', 'medium', 'high')),
  rating TEXT CHECK (rating IS NULL OR rating IN ('good', 'wrong', 'unsure', 'outdated', 'hallucinated')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  mission_id TEXT REFERENCES intelligence_missions(mission_id) ON DELETE SET NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_friction_events_account_kind_idx ON nodus_kaizen_friction_events(account_id, kind, created_at DESC);
CREATE INDEX nodus_kaizen_friction_events_account_signal_idx ON nodus_kaizen_friction_events(account_id, signal_key, created_at DESC) WHERE signal_key IS NOT NULL;
CREATE INDEX nodus_kaizen_friction_events_account_question_idx ON nodus_kaizen_friction_events(account_id, question_hash, created_at DESC) WHERE question_hash IS NOT NULL;

CREATE TABLE nodus_kaizen_proposals (
  proposal_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('memory_add', 'memory_correct', 'persona_guidance', 'retrieval_tuning', 'dataset_candidate')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'applied', 'rejected', 'expired', 'superseded')),
  signal_key TEXT NOT NULL,
  supersede_scope TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary TEXT NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 2000),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_reason TEXT,
  supersedes_proposal_id TEXT REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE SET NULL,
  applied_effect JSONB CHECK (applied_effect IS NULL OR jsonb_typeof(applied_effect) = 'object')
);
CREATE INDEX nodus_kaizen_proposals_account_status_idx ON nodus_kaizen_proposals(account_id, status, created_at DESC);
CREATE INDEX nodus_kaizen_proposals_account_kind_idx ON nodus_kaizen_proposals(account_id, kind, status);
-- One open proposal per (account, signal): repeat friction is absorbed
-- into the open proposal (occurrence_count++), never a duplicate card.
CREATE UNIQUE INDEX nodus_kaizen_proposals_open_signal_idx ON nodus_kaizen_proposals(account_id, signal_key) WHERE status = 'pending';

-- Proposal status guard: pending may resolve or be superseded; approved
-- may only become applied; applied / rejected / expired / superseded are
-- terminal. Same-status updates (occurrence count, timestamps) pass.
CREATE FUNCTION nodus_kaizen_validate_proposal_transition() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  IF (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'expired', 'superseded')) OR
     (OLD.status = 'approved' AND NEW.status = 'applied') THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid nodus kaizen proposal transition: % -> %', OLD.status, NEW.status;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER nodus_kaizen_proposal_transition_guard
  BEFORE UPDATE OF status ON nodus_kaizen_proposals
  FOR EACH ROW EXECUTE FUNCTION nodus_kaizen_validate_proposal_transition();

CREATE TABLE nodus_kaizen_proposal_events (
  event_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('proposed', 'occurrence', 'approved', 'applied', 'rejected', 'expired', 'superseded')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'system', 'nodus')),
  actor_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_proposal_events_proposal_idx ON nodus_kaizen_proposal_events(proposal_id, created_at);

CREATE FUNCTION nodus_kaizen_reject_proposal_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'nodus kaizen proposal events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER nodus_kaizen_proposal_events_append_only
  BEFORE UPDATE OR DELETE ON nodus_kaizen_proposal_events
  FOR EACH ROW EXECUTE FUNCTION nodus_kaizen_reject_proposal_event_mutation();

CREATE TABLE nodus_kaizen_memories (
  memory_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('personReference', 'project', 'preference', 'generalFact', 'instruction')),
  scope TEXT NOT NULL CHECK (scope IN ('global', 'conversation')),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 8 AND 200),
  conversation_id TEXT,
  source TEXT NOT NULL DEFAULT 'kaizen_proposal' CHECK (source = 'kaizen_proposal'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  superseded_by TEXT REFERENCES nodus_kaizen_memories(memory_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_memories_account_active_idx ON nodus_kaizen_memories(account_id, active, updated_at DESC);

CREATE TABLE nodus_kaizen_persona_guidance (
  guidance_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 400),
  version INTEGER NOT NULL CHECK (version >= 1),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_persona_guidance_account_version_idx ON nodus_kaizen_persona_guidance(account_id, version DESC);
-- One active persona guidance string per account, ever.
CREATE UNIQUE INDEX nodus_kaizen_persona_guidance_active_idx ON nodus_kaizen_persona_guidance(account_id) WHERE active;

CREATE TABLE nodus_kaizen_tuning (
  tuning_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE CASCADE,
  hint_key TEXT NOT NULL CHECK (hint_key IN ('memory_top_k', 'prefer_global_memory', 'freshness_weight')),
  hint_value JSONB NOT NULL CHECK (jsonb_typeof(hint_value) IN ('number', 'boolean')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_tuning_account_key_idx ON nodus_kaizen_tuning(account_id, hint_key, created_at DESC);
-- One active value per (account, hint key), ever.
CREATE UNIQUE INDEX nodus_kaizen_tuning_active_idx ON nodus_kaizen_tuning(account_id, hint_key) WHERE active;

CREATE TABLE nodus_kaizen_dataset_candidates (
  candidate_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES nodus_kaizen_proposals(proposal_id) ON DELETE CASCADE,
  question_hash TEXT CHECK (question_hash IS NULL OR question_hash ~ '^[0-9a-f]{64}$'),
  original_answer_hash TEXT CHECK (original_answer_hash IS NULL OR original_answer_hash ~ '^[0-9a-f]{64}$'),
  verified_answer_hash TEXT CHECK (verified_answer_hash IS NULL OR verified_answer_hash ~ '^[0-9a-f]{64}$'),
  source_verification_id TEXT,
  privacy_class TEXT NOT NULL CHECK (privacy_class IN ('public_data', 'internal_non_secret')),
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status = 'pending_review'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nodus_kaizen_dataset_candidates_account_status_idx ON nodus_kaizen_dataset_candidates(account_id, status, created_at DESC);

REVOKE ALL ON nodus_kaizen_settings, nodus_kaizen_friction_events,
  nodus_kaizen_proposals, nodus_kaizen_proposal_events, nodus_kaizen_memories,
  nodus_kaizen_persona_guidance, nodus_kaizen_tuning,
  nodus_kaizen_dataset_candidates FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON nodus_kaizen_settings, nodus_kaizen_friction_events,
  nodus_kaizen_proposals, nodus_kaizen_proposal_events, nodus_kaizen_memories,
  nodus_kaizen_persona_guidance, nodus_kaizen_tuning,
  nodus_kaizen_dataset_candidates TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE ON nodus_kaizen_settings, nodus_kaizen_friction_events,
  nodus_kaizen_proposals, nodus_kaizen_memories,
  nodus_kaizen_persona_guidance, nodus_kaizen_tuning,
  nodus_kaizen_dataset_candidates TO modula_api;
GRANT SELECT, INSERT ON nodus_kaizen_proposal_events TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '104')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
