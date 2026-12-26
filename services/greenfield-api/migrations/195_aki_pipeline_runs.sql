-- 195_aki_pipeline_runs (OpenWeb→Greenfield intelligence port, slice 4)
-- Persisted proof artifacts for AKI claim-pipeline runs: the source
-- text's hash, the per-claim decomposition + AKI assessment results and
-- a summary, written atomically when a run completes. The claims
-- themselves live in intelligence_claims with their own AKI event log;
-- this table is the run-level record that ties a submitted text to the
-- claims and verdicts it produced.

CREATE TABLE intelligence_aki_pipeline_runs (
  run_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  source_text TEXT NOT NULL CHECK (char_length(source_text) BETWEEN 1 AND 20000),
  source_hash TEXT NOT NULL CHECK (char_length(source_hash) = 64),
  claims JSONB NOT NULL CHECK (jsonb_typeof(claims) = 'array'),
  summary JSONB NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX intelligence_aki_pipeline_runs_owner_idx ON intelligence_aki_pipeline_runs (owner_account_id, created_at DESC);

REVOKE ALL ON intelligence_aki_pipeline_runs FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON intelligence_aki_pipeline_runs TO modula_api;
GRANT SELECT ON intelligence_aki_pipeline_runs TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '195')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
