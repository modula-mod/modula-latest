-- 188_locked_spaces_game_markers (PROVISIONAL number, finds 500-501).
--
-- Many open slices provisionally claim 188 and the fenced CI tip stays
-- 187_founder_signing_approval; this file must be renumbered at merge
-- time in landing order, and no fenced pin is bumped here.
--
-- Find 500: a locked space that truly stops at the server. The space
-- owns module membership only -- module data stays in its existing
-- tables, nothing is copied or moved by this migration. While locked
-- (or once unlocked_until passes) the API refuses to return the label
-- or the membership, unlock needs recent step-up authentication, and
-- the push worker suppresses deliveries tagged with a member module
-- or the space itself. This is NOT OS-level invisibility: Modula
-- cannot hide itself from the operating system, and the API says so
-- (osInvisibility: false) instead of promising it.
--
-- Find 501: private timeline markers on real Gubic play sessions
-- (082). Markers are timestamps, not recordings: no media, no capture
-- state and no sharing column exists here, because recording is off
-- and unbuilt. A marker never outlives its session.

CREATE TABLE greenfield_locked_spaces (
  space_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  state TEXT NOT NULL DEFAULT 'locked' CHECK (state IN ('locked', 'unlocked')),
  unlocked_until TIMESTAMPTZ,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((state = 'unlocked') = (unlocked_until IS NOT NULL))
);
CREATE INDEX greenfield_locked_spaces_account_idx
  ON greenfield_locked_spaces(account_id, created_at, space_id);

CREATE TABLE greenfield_locked_space_modules (
  space_id TEXT NOT NULL REFERENCES greenfield_locked_spaces(space_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  module_id TEXT NOT NULL CHECK (char_length(module_id) BETWEEN 1 AND 128),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (space_id, module_id),
  -- One module, one space per account, enforced by the database and not
  -- only by a service check two requests could race past.
  UNIQUE (account_id, module_id)
);
CREATE INDEX greenfield_locked_space_modules_module_idx
  ON greenfield_locked_space_modules(module_id, space_id);

CREATE TABLE greenfield_gubic_session_markers (
  marker_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES greenfield_gubic_play_sessions(session_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  source TEXT NOT NULL CHECK (source IN ('player', 'game')),
  offset_ms BIGINT NOT NULL CHECK (offset_ms BETWEEN 0 AND 86400000),
  label TEXT CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 120),
  event_key TEXT CHECK (event_key IS NULL OR event_key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((source = 'game') = (event_key IS NOT NULL))
);
CREATE INDEX greenfield_gubic_session_markers_session_idx
  ON greenfield_gubic_session_markers(session_id, offset_ms, created_at, marker_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_locked_spaces,
  greenfield_locked_space_modules, greenfield_gubic_session_markers TO modula_api;
GRANT SELECT ON greenfield_locked_spaces, greenfield_locked_space_modules
  TO modula_worker;
GRANT SELECT ON greenfield_locked_spaces, greenfield_locked_space_modules,
  greenfield_gubic_session_markers TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
