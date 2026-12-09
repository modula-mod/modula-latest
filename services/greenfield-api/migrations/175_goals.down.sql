-- Rollback for 175_goals: drop the goals tables and restore schema
-- version 174. Goal state exists only from migration 175 onward, so
-- nothing needs converting back. Entries cascade from the goal rows.

DROP TABLE IF EXISTS greenfield_goal_progress_entries;
DROP TABLE IF EXISTS greenfield_goals;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '174')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
