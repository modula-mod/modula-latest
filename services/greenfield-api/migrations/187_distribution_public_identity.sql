-- Distribution ideas 1+2 (2026-12-12): public identity pages and one
-- embed type. NUMBER PROVISIONAL: main is at 186; PR #463 and parallel
-- 2026-12-12 clusters may also claim 187 — renumber at merge, in train order.
--
-- Indexing is a separate, explicit opt-in. A public identity is NOT
-- consent to be search-indexed: no row, or false, means noindex and
-- absence from the sitemap. Nothing is backfilled.
--
-- Embed tokens are publishable by design (they sit in third-party HTML),
-- so they are scoped to one read, bound to exact origins, expiring and
-- revocable, and only the SHA-256 hash is stored.

CREATE TABLE greenfield_public_identity_settings (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  indexing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_identity_embed_tokens (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (scope = 'identity_card:read'),
  allowed_origins TEXT[] NOT NULL CHECK (cardinality(allowed_origins) BETWEEN 1 AND 10),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_identity_embed_tokens_actor_idx
  ON greenfield_identity_embed_tokens (actor_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_public_identity_settings TO modula_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_identity_embed_tokens TO modula_api;
GRANT SELECT ON greenfield_public_identity_settings, greenfield_identity_embed_tokens TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
