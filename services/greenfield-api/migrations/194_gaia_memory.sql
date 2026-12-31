-- 194_gaia_memory (OpenWeb→Greenfield intelligence port, slice 3)
-- DB-backed GAIA memory, replacing the Python fork's /tmp JSON files
-- (open_webui/gaia/memory_manager.py: short_term_memory.json and
-- long_term_memory.json on local disk — lost on restart, shared across
-- users of the process, invisible to any other surface). One row per
-- (owner, kind, key); values are bounded JSON documents written only
-- through the owner-scoped GAIA memory routes.

CREATE TABLE intelligence_gaia_memories (
  memory_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('short_term','long_term')),
  key TEXT NOT NULL CHECK (char_length(btrim(key)) BETWEEN 1 AND 200),
  value JSONB NOT NULL,
  mission_id TEXT NULL REFERENCES intelligence_missions(mission_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_account_id, kind, key)
);
CREATE INDEX intelligence_gaia_memories_owner_idx ON intelligence_gaia_memories (owner_account_id, kind, updated_at DESC);

REVOKE ALL ON intelligence_gaia_memories FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON intelligence_gaia_memories TO modula_api;
GRANT SELECT ON intelligence_gaia_memories TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '194')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
