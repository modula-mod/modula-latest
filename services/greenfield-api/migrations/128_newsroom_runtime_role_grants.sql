-- 128_newsroom_runtime_role_grants
--
-- Runtime role grants for the Newsroom tables. Migration 126 created
-- greenfield_newsroom_editions + greenfield_newsroom_sends without grants,
-- so the least-privilege roles could not use them: the API owns both
-- tables (it composes, reviews and fans editions out) and the worker only
-- reads editions (the digest pass's "From Modula" lookup, Newsroom phase
-- 2). The backup role already has SELECT on all tables via the ALTER
-- DEFAULT PRIVILEGES in 030.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_newsroom_editions,
  greenfield_newsroom_sends
TO modula_api;

GRANT SELECT ON
  greenfield_newsroom_editions
TO modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '128')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
