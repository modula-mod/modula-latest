-- Reverses provisional 189. Loses rule versions, search feedback and
-- declared labels; no existing table is touched.
DROP TABLE IF EXISTS greenfield_declared_identity_labels;
DROP TABLE IF EXISTS greenfield_search_feedback_daily_usage;
DROP TABLE IF EXISTS greenfield_search_relevance_feedback;
DROP TABLE IF EXISTS greenfield_community_rule_versions;
INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
