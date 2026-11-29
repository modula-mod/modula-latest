-- MODULE-REVIEWS-01: ratings + text reviews for registry modules, one
-- review per account per module version.
--
-- This is deliberately separate from the older greenfield_module_ratings
-- table (migration 038): that table holds one bare 1-5 rating per account
-- per module (no version, no text) and backs the existing
-- PUT /v1/registry/modules/:moduleId/rating endpoint, which is left
-- untouched. The reviews table adds per-version granularity and optional
-- review text; aggregates are computed in the read path (count, average,
-- 1-5 distribution) with no separate aggregate table in v1.
--
-- Reviews are public-readable: the only author fact ever returned is the
-- account's public primary handle (joined at read time, never stored
-- here). No moderation/admin endpoints in v1.
--
-- No sequences (avoids the ledger-security sequence-coverage check).

CREATE TABLE greenfield_module_reviews (
  review_id TEXT PRIMARY KEY CHECK (review_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  module_id TEXT NOT NULL CHECK (char_length(module_id) BETWEEN 1 AND 128),
  version TEXT NOT NULL CHECK (char_length(version) BETWEEN 1 AND 64),
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  review_text TEXT CHECK (review_text IS NULL OR char_length(review_text) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, module_id, version)
);
CREATE INDEX greenfield_module_reviews_module_idx
  ON greenfield_module_reviews(module_id, version, created_at DESC, review_id DESC);
CREATE INDEX greenfield_module_reviews_account_idx
  ON greenfield_module_reviews(account_id, updated_at DESC);

REVOKE ALL ON greenfield_module_reviews FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_module_reviews TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_module_reviews TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '113')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
