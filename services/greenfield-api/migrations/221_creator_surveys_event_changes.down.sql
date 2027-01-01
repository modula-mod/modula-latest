DROP TABLE IF EXISTS greenfield_community_event_transfers;
DROP TABLE IF EXISTS greenfield_community_event_change_policies;
DROP TABLE IF EXISTS greenfield_creator_subscription_surveys;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '220')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
