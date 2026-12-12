-- 183_gubic_activity_sharing: opt-in Gubic friend activity (find 29).
--
-- Play sessions, the library and achievement unlocks already exist
-- (082). The only new state Gubic home needs is the person's sharing
-- choice. No row means private: both flags default to false and a row
-- is written only when the person changes the setting, so existing
-- play history is never shared retroactively by a migration.
--
-- Sharing is read-time filtered in the home service: mutual follows
-- only, blocks either way excluded, and an Invisible Focus state
-- (greenfield_actor_presence.focus_masked, 169) suppresses activity
-- entirely. Nothing here records scores, rewards or live presence.

CREATE TABLE greenfield_gubic_activity_sharing (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id),
  share_recently_played BOOLEAN NOT NULL DEFAULT FALSE,
  share_achievements BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE ON greenfield_gubic_activity_sharing TO modula_api;
GRANT SELECT ON greenfield_gubic_activity_sharing TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '183')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
