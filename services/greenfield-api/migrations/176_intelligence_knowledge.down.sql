-- Rollback for 176_intelligence_knowledge: drop the knowledge tables,
-- triggers and functions, and restore schema version 175. Knowledge state
-- exists only from migration 176 onward, so nothing needs converting back.

DROP TRIGGER IF EXISTS intelligence_claim_transition_guard ON intelligence_claims;
DROP TRIGGER IF EXISTS intelligence_claim_events_append_only ON intelligence_claim_events;
DROP TABLE IF EXISTS intelligence_claim_events;
DROP TABLE IF EXISTS intelligence_claim_relations;
DROP TABLE IF EXISTS intelligence_knowledge_evidence;
DROP TABLE IF EXISTS intelligence_claims;
DROP FUNCTION IF EXISTS intelligence_validate_claim_transition();
DROP FUNCTION IF EXISTS intelligence_reject_claim_event_mutation();

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '175')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
