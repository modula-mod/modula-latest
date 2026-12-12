-- Rollback for 185_forge_checklist_answer_provenance.
DROP TRIGGER IF EXISTS ai_answer_correction_events_append_only ON ai_answer_correction_events;
DROP TABLE IF EXISTS ai_answer_correction_events;
DROP TABLE IF EXISTS ai_answer_corrections;
DROP TABLE IF EXISTS forge_draft_declarations;
DROP FUNCTION IF EXISTS ai_reject_correction_event_mutation();

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '184')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
