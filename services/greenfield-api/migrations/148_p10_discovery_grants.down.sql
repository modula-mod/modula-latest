-- 148_p10_discovery_grants (down)
--
-- Revokes the runtime role grants and restores schema version 147.
-- The tables stay: only the grants are removed.
--
-- modula_backup is deliberately not revoked: it held SELECT on the three
-- tables since 142 created them, via the ALTER DEFAULT PRIVILEGES grant
-- in 030, independent of this migration — revoking it here would remove a
-- privilege the pre-migration state already had.
--
-- The version is restored to 147, the ledger tip once this migration is
-- removed — NOT to 142. The recorded value in production before this
-- migration was 142, but that value was itself the 142 out-of-order
-- regression; restoring it would reintroduce the defect this migration
-- repairs.

REVOKE SELECT, INSERT, UPDATE, DELETE ON greenfield_topic_feeds FROM modula_api;
REVOKE SELECT ON greenfield_topic_feeds FROM modula_worker;

REVOKE SELECT, INSERT, UPDATE, DELETE ON greenfield_hashtag_follows FROM modula_api;
REVOKE SELECT ON greenfield_hashtag_follows FROM modula_worker;

REVOKE SELECT, INSERT, UPDATE, DELETE ON greenfield_algorithm_topic_controls FROM modula_api;
REVOKE SELECT ON greenfield_algorithm_topic_controls FROM modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '147')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
