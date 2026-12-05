-- 153_teen_safety (down)
--
-- Drops the P17 Teen Accounts + Family Centre tables and columns.
-- Loses family links, teen safety settings and daily activity history,
-- and any on-behalf-of report attribution. The chain falls back to 152.

DROP TABLE IF EXISTS greenfield_teen_daily_activity;
DROP TABLE IF EXISTS greenfield_teen_safety_settings;
DROP TABLE IF EXISTS greenfield_family_links;
DROP INDEX IF EXISTS reports_on_behalf_idx;
ALTER TABLE reports DROP COLUMN IF EXISTS on_behalf_of_actor_id;
ALTER TABLE greenfield_accounts DROP COLUMN IF EXISTS date_of_birth;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '152')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
