-- Rollback for 188_locked_spaces_game_markers (provisional): drop the
-- locked spaces, their membership and the session markers, and restore
-- schema version 187. Module data and Gubic play sessions (082) are
-- untouched; without these tables nothing is locked and no marker
-- exists, which is the pre-188 behaviour.

DROP TABLE IF EXISTS greenfield_gubic_session_markers;
DROP TABLE IF EXISTS greenfield_locked_space_modules;
DROP TABLE IF EXISTS greenfield_locked_spaces;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
