-- 188 (provisional; renumber at merge if another 188 lands first)
-- Finds 473 / 474 / 480.
--
-- 473: owner-private, diagnostic-only crawls of a Forge draft's DECLARED
-- surface. No code is executed, no account is created, no credential is
-- stored, and a row is never approval, certification or a publishing gate.
-- Signing and publishing are separate systems and are not touched here.
-- 474: exact-version device test records. Absence of a row means the honest
-- "Not tested yet"; it never changes a release's availability.
-- 480: Modula's own opt-in Gubic play-time submissions. No external source
-- is scraped or imported. Retired reasons stay private to the account.

CREATE TABLE forge_diagnostic_runs (
  run_id TEXT PRIMARY KEY CHECK (run_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  draft_id TEXT NOT NULL REFERENCES forge_drafts(draft_id) ON DELETE CASCADE,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  product_id TEXT NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 160),
  version TEXT NOT NULL CHECK (char_length(version) BETWEEN 1 AND 80),
  draft_fingerprint TEXT NOT NULL CHECK (draft_fingerprint ~ '^[0-9a-f]{64}$'),
  mode TEXT NOT NULL CHECK (mode = 'declared-surface-static'),
  synthetic_identity TEXT NOT NULL CHECK (synthetic_identity = 'synthetic-tester-a'),
  findings JSONB NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  snapshots JSONB NOT NULL CHECK (jsonb_typeof(snapshots) = 'array'),
  coverage JSONB NOT NULL CHECK (jsonb_typeof(coverage) = 'object'),
  limitations JSONB NOT NULL CHECK (jsonb_typeof(limitations) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (draft_id, draft_fingerprint, mode)
);
CREATE INDEX forge_diagnostic_runs_owner_recent_idx
  ON forge_diagnostic_runs(owner_account_id, created_at DESC);
CREATE INDEX forge_diagnostic_runs_draft_recent_idx
  ON forge_diagnostic_runs(draft_id, created_at DESC);

CREATE TABLE greenfield_device_compatibility_tests (
  test_id TEXT PRIMARY KEY CHECK (test_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  release_id TEXT NOT NULL REFERENCES greenfield_module_releases(release_id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 160),
  version TEXT NOT NULL CHECK (char_length(version) BETWEEN 1 AND 80),
  device_profile TEXT NOT NULL CHECK (device_profile IN (
    'ios-phone','ios-tablet','android-phone','android-tablet','macos','web-desktop','web-mobile'
  )),
  outcome TEXT NOT NULL CHECK (outcome IN ('ready','works_with_adjustments','not_for_this_device')),
  criteria_version TEXT NOT NULL CHECK (criteria_version = '1'),
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reasons) = 'array'),
  evidence_note TEXT NOT NULL CHECK (char_length(evidence_note) BETWEEN 1 AND 1000),
  host_version TEXT CHECK (host_version IS NULL OR char_length(host_version) BETWEEN 1 AND 80),
  os_version TEXT CHECK (os_version IS NULL OR char_length(os_version) BETWEEN 1 AND 80),
  tested_at TIMESTAMPTZ NOT NULL,
  tester_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  invalidated_at TIMESTAMPTZ,
  invalidated_by_account_id TEXT REFERENCES greenfield_accounts(account_id),
  invalidation_reason TEXT CHECK (invalidation_reason IS NULL OR char_length(invalidation_reason) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((invalidated_at IS NULL) = (invalidation_reason IS NULL))
);
CREATE INDEX greenfield_device_compatibility_lookup_idx
  ON greenfield_device_compatibility_tests(product_id, version, device_profile, tested_at DESC)
  WHERE invalidated_at IS NULL;

CREATE TABLE greenfield_gubic_playtime_submissions (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  game_id TEXT NOT NULL REFERENCES greenfield_game_catalogue_entries(game_id) ON DELETE CASCADE,
  playstyle TEXT NOT NULL CHECK (playstyle IN ('main','main_plus_extras','completionist','retired')),
  minutes INTEGER CHECK (minutes IS NULL OR minutes BETWEEN 1 AND 600000),
  source TEXT NOT NULL CHECK (source IN ('self_reported','recorded_sessions')),
  share_in_aggregate BOOLEAN NOT NULL DEFAULT FALSE,
  retired_reason TEXT CHECK (retired_reason IS NULL OR char_length(retired_reason) BETWEEN 1 AND 500),
  release_version TEXT CHECK (release_version IS NULL OR char_length(release_version) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, game_id, playstyle),
  CHECK (playstyle = 'retired' OR retired_reason IS NULL),
  CHECK (playstyle = 'retired' OR minutes IS NOT NULL)
);
CREATE INDEX greenfield_gubic_playtime_aggregate_idx
  ON greenfield_gubic_playtime_submissions(game_id, playstyle)
  WHERE share_in_aggregate AND minutes IS NOT NULL;

REVOKE ALL ON forge_diagnostic_runs, greenfield_device_compatibility_tests,
  greenfield_gubic_playtime_submissions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT ON forge_diagnostic_runs TO modula_api;
GRANT SELECT, INSERT, UPDATE ON greenfield_device_compatibility_tests TO modula_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_gubic_playtime_submissions TO modula_api;
GRANT SELECT ON forge_diagnostic_runs, greenfield_device_compatibility_tests,
  greenfield_gubic_playtime_submissions TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
