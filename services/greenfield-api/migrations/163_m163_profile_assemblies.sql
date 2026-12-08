-- 163_m163_profile_assemblies: Profile Packages (modula.profile v1) —
-- assembly profiles: named, portable arrangements of the shell owned by an
-- account (tabs, Board layout, installed references, shareable settings,
-- identity suggestions). A profile is arrangement, never content: no
-- credentials, messages, drafts, Nodus/Moliboo state or social graph can be
-- stored here — the package validator's allowlist + denylist scan enforces
-- that at the API boundary, and the export path composes documents
-- field-by-field from these sections only.
--
-- Cardinality: many assemblies per account (cap 25 enforced in the service),
-- at most one ACTIVE assembly per account (greenfield_active_assembly_profile
-- is keyed by account). Deleting the active profile clears the binding in the
-- service; the FK cascade covers hard account/profile deletion.

CREATE TABLE IF NOT EXISTS greenfield_profile_assemblies (
  profile_id UUID PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  origin TEXT NOT NULL CHECK (origin IN ('created', 'imported', 'fork')),
  source_handle TEXT,
  source_name TEXT,
  identity JSONB NOT NULL DEFAULT '{}'::jsonb,
  assembly JSONB NOT NULL DEFAULT '{}'::jsonb,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS greenfield_profile_assemblies_owner_idx
  ON greenfield_profile_assemblies (owner_account_id, deleted_at);

CREATE TABLE IF NOT EXISTS greenfield_active_assembly_profile (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  profile_id UUID NOT NULL REFERENCES greenfield_profile_assemblies(profile_id) ON DELETE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_profile_assemblies TO modula_api, modula_worker;
GRANT SELECT ON greenfield_profile_assemblies TO modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_active_assembly_profile TO modula_api, modula_worker;
GRANT SELECT ON greenfield_active_assembly_profile TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '163')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
