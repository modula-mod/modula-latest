-- 148_p10_discovery_grants: runtime role grants for the P10 discovery tables.
--
-- Migration 142 created greenfield_topic_feeds, greenfield_hashtag_follows
-- and greenfield_algorithm_topic_controls without any GRANT/REVOKE
-- statements, so the least-privilege runtime roles could not use them at
-- all: the API could not read the tables (Postgres 42501 on every public
-- P10 discovery route in production) and the worker could not read them
-- either. This migration applies the same per-table REVOKE + GRANT blocks
-- every neighbouring migration uses (147, 146, 141, ...). It is the durable
-- repo fix for the defect; a one-off GRANT in production fixed the live
-- routes first, but any fresh database built from the migrations still
-- reproduced the bug without this migration.
--
-- Schema version: 142 applied out of order in production (after 145/146/
-- 147) and wrote schema_version back to '142' while the ledger tip was
-- 147. This migration re-asserts schema_version to the ledger tip. The
-- repo convention — enforced by scripts/verify-migration-ordering.mjs and
-- scripts/verify-migration-tip.ts — is that a migration writes its own
-- number as the version and the tip migration always writes the version,
-- so the value written here is '148': the ledger tip once this migration
-- has applied. That repairs the '142' regression, because the recorded
-- version again equals the ledger tip.
--
-- All statements are idempotent (REVOKE/GRANT tolerate the privilege
-- already being in the desired state, and the version write is an
-- upsert), so re-running this migration is safe.

REVOKE ALL ON greenfield_topic_feeds FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_topic_feeds TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_topic_feeds TO modula_api;

REVOKE ALL ON greenfield_hashtag_follows FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_hashtag_follows TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_hashtag_follows TO modula_api;

REVOKE ALL ON greenfield_algorithm_topic_controls FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_algorithm_topic_controls TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_algorithm_topic_controls TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '148')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
