-- Rollback for 223_thoughts: thought reports become 'other' (the 036
-- pattern, so the report history survives), the reports CHECK narrows
-- back to the 150 set, the thought tables drop (reactions first by
-- CASCADE from the thought row), and the schema version returns to 187.

UPDATE reports SET target_type = 'other' WHERE target_type = 'thought';

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'live-stream', 'profile_media', 'other'));

DROP TABLE IF EXISTS greenfield_thought_reactions;
DROP TABLE IF EXISTS greenfield_thoughts;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '222')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
