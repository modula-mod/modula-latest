-- Rollback for 182_handle_marketplace: drop the watchlist and blocked
-- tables, remove only the reserved words this migration seeded (by
-- registry version, so a word that pre-existed under another version is
-- untouched), drop the hold columns, restore schema version 181.
-- Handles claimed out of an expired hold stay claimed — rolling back
-- the schema must not un-claim somebody's name.

DROP TABLE IF EXISTS greenfield_handle_watchlist;
DROP TABLE IF EXISTS greenfield_blocked_handles;

DELETE FROM greenfield_reserved_identifiers
WHERE registry_version = '2026-12-11.handles-v1';

ALTER TABLE greenfield_handles DROP COLUMN IF EXISTS hold_until;
ALTER TABLE greenfield_handles DROP COLUMN IF EXISTS released_at;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '181')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
