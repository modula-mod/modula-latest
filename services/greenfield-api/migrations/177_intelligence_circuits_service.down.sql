-- Down for 177_intelligence_circuits_service: drop the service tables and
-- guards, leaving the 056 circuit and revision tables as they were.
DROP TABLE IF EXISTS intelligence_circuit_reuses;
DROP TRIGGER IF EXISTS intelligence_circuit_events_append_only ON intelligence_circuit_events;
DROP TABLE IF EXISTS intelligence_circuit_events;
DROP FUNCTION IF EXISTS intelligence_reject_circuit_event_mutation();
DROP TABLE IF EXISTS intelligence_circuit_provenance;
DROP TRIGGER IF EXISTS intelligence_circuit_transition_guard ON intelligence_circuits;
DROP FUNCTION IF EXISTS intelligence_validate_circuit_transition();

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '176')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
