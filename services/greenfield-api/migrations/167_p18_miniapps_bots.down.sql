-- Rollback for 167_p18_miniapps_bots: drop the P18 tables (bot events,
-- installs, Mini App registry rows, bots) and restore schema version 166.
-- Bot actor rows in actors (kind 'service') are left in place: they are
-- inert without a greenfield_bots row and other tables may reference them.

DROP TABLE IF EXISTS greenfield_bot_message_keyboards;
DROP TABLE IF EXISTS greenfield_bot_events;
DROP TABLE IF EXISTS greenfield_mini_app_installs;
DROP TABLE IF EXISTS greenfield_mini_apps;
DROP TABLE IF EXISTS greenfield_bots;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '166')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
