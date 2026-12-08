-- 164_profile_tabs: custom profile tabs (DESIGN.md §10.2).
--
-- One ordered tab set per social profile: the five built-ins (posts, media,
-- video, modules, saved) materialised lazily by ProfileTabsService plus
-- custom tabs (collection / module / feed / link) owned by the profile
-- owner. Built-ins can be reordered and hidden, never deleted (enforced in
-- the service); custom tabs are soft-deleted. Migration 163 is taken by the
-- profile-assemblies programme; this migration is next in merge order.

CREATE TABLE IF NOT EXISTS greenfield_profile_tabs (
  tab_id UUID PRIMARY KEY,
  owner_actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('builtin','collection','module','feed','link')),
  builtin_key TEXT CHECK (builtin_key IS NULL OR builtin_key IN ('posts','media','video','modules','saved')),
  title TEXT NOT NULL,
  icon TEXT,
  target JSONB NOT NULL DEFAULT '{}'::jsonb,
  position INTEGER NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CHECK ((kind = 'builtin') = (builtin_key IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS greenfield_profile_tabs_owner_builtin_unique
  ON greenfield_profile_tabs (owner_actor_id, builtin_key)
  WHERE kind = 'builtin' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS greenfield_profile_tabs_owner_position_idx
  ON greenfield_profile_tabs (owner_actor_id, position)
  WHERE deleted_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_profile_tabs TO modula_api, modula_worker;
GRANT SELECT ON greenfield_profile_tabs TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '164')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
