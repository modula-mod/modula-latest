-- 187 down: drop Doors, Trust Ladder, drafts, repairs and their audit.
DROP TABLE IF EXISTS moliboo_core_events;
DROP FUNCTION IF EXISTS moliboo_reject_core_event_mutation();
DROP TABLE IF EXISTS moliboo_repairs;
DROP TABLE IF EXISTS moliboo_action_drafts;
DROP TABLE IF EXISTS moliboo_prevention_rules;
DROP TABLE IF EXISTS moliboo_trust_grants;
DROP TABLE IF EXISTS moliboo_doors;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
