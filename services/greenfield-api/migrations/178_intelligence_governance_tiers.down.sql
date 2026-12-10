-- Down for 178_intelligence_governance_tiers: drop objectives, autonomy
-- grants, governance events and the tier columns, leaving missions and
-- Governor decisions in their pre-tier shape.
ALTER TABLE intelligence_missions
  DROP COLUMN IF EXISTS grant_id,
  DROP COLUMN IF EXISTS objective_id;
DROP TRIGGER IF EXISTS intelligence_governance_events_append_only ON intelligence_governance_events;
DROP TABLE IF EXISTS intelligence_governance_events;
DROP FUNCTION IF EXISTS intelligence_reject_governance_event_mutation();
DROP TABLE IF EXISTS intelligence_autonomy_grants;
DROP TABLE IF EXISTS intelligence_objectives;
ALTER TABLE intelligence_governor_decisions
  DROP CONSTRAINT IF EXISTS intelligence_governor_decisions_tier_policy_pair,
  DROP COLUMN IF EXISTS policy_version,
  DROP COLUMN IF EXISTS tier;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '177')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
