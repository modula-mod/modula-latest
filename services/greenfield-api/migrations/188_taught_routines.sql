-- 188_taught_routines (X find 499, PROVISIONAL number -- renumber at merge
-- if another 188 lands first): teach-Moliboo-once routine cards.
-- Steps are declared module verbs only (closed shape in code: no screen,
-- keystroke or credential field exists). Revisions are immutable rows;
-- trials are validation records with the expectation written first and no
-- trial input values retained. No executor state: unattended running is
-- not enabled by this migration.

CREATE TABLE intelligence_taught_routines (
  routine_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
  status TEXT NOT NULL CHECK (status IN ('draft','ready')),
  latest_revision_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_taught_routines_owner_idx ON intelligence_taught_routines (owner_account_id, updated_at DESC);

CREATE TABLE intelligence_taught_revisions (
  revision_id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES intelligence_taught_routines(routine_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  card JSONB NOT NULL CHECK (jsonb_typeof(card) = 'object'),
  created_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (routine_id, version)
);

CREATE TABLE intelligence_taught_trials (
  trial_id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES intelligence_taught_routines(routine_id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES intelligence_taught_revisions(revision_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fresh','exception')),
  expected_outcome TEXT NOT NULL CHECK (expected_outcome IN ('valid','invalid')),
  expected_result TEXT NOT NULL CHECK (char_length(expected_result) BETWEEN 1 AND 500),
  passed BOOLEAN NOT NULL,
  detail JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_taught_trials_revision_idx ON intelligence_taught_trials (revision_id, created_at DESC);

REVOKE ALL ON intelligence_taught_routines, intelligence_taught_revisions, intelligence_taught_trials FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON intelligence_taught_routines, intelligence_taught_revisions, intelligence_taught_trials TO modula_api;
GRANT SELECT ON intelligence_taught_routines, intelligence_taught_revisions, intelligence_taught_trials TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
