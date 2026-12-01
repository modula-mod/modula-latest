-- 128_newsroom_runtime_role_grants (down)
--
-- Revokes the runtime role grants and restores schema version 127.
-- The tables stay: only the grants are removed.
REVOKE SELECT, INSERT, UPDATE, DELETE ON
  greenfield_newsroom_editions,
  greenfield_newsroom_sends
FROM modula_api;

REVOKE SELECT ON
  greenfield_newsroom_editions
FROM modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '127')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
