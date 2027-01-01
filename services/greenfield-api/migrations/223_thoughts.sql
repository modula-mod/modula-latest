-- Thoughts domain (provisional 188; main tip at authoring was 187 and
-- other PR-only branches also carry a provisional 188, so this number
-- MUST be renumbered against the queue before any merge).
--
-- One short-lived, text-first thought per identity: optional text (at
-- most 60 graphemes, enforced in the service because SQL character
-- counts are not grapheme counts), an optional feeling from the fixed
-- catalogue, up to three emojis, and an optional provider GIF. This is
-- deliberately NOT a story (stories require image/video and live a
-- fixed 24 hours) and NOT a Focus/presence status or a profile field.
-- There is no music column: no licensed catalogue exists behind the
-- API, and capabilities say so.
--
-- "One live thought" is a partial unique index on the non-deleted row.
-- Expiry is a clock comparison, so an expired row keeps that slot until
-- it is replaced, deleted or swept; every read treats it as absent and
-- the replace transaction soft-deletes it before inserting. Reactions
-- belong to a thought id, so a replacement never inherits them, while
-- an in-place edit preserves them. Expired/deleted rows are hard-purged
-- by the retention sweep 30 days after expiry or deletion, whichever
-- the row reached, and reactions cascade.

CREATE TABLE greenfield_thoughts (
  thought_id TEXT PRIMARY KEY,                 -- uuid, service-minted
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  -- Grapheme cap (60) lives in the service; this bound only stops an
  -- unbounded row (60 joined emoji graphemes stay far below it).
  text TEXT CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 2000),
  feeling_id TEXT CHECK (feeling_id IS NULL OR feeling_id IN (
    'calm','happy','grateful','excited','hopeful','focused','creative',
    'playful','thoughtful','quiet','tired','celebrating')),
  emojis JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(emojis) = 'array' AND jsonb_array_length(emojis) <= 3),
  gif JSONB CHECK (gif IS NULL OR jsonb_typeof(gif) = 'object'),
  audience TEXT NOT NULL
    CHECK (audience IN ('public','followers','close','private')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (expires_at > created_at),
  CHECK (
    text IS NOT NULL
    OR feeling_id IS NOT NULL
    OR jsonb_array_length(emojis) > 0
    OR gif IS NOT NULL)
);

CREATE UNIQUE INDEX greenfield_thoughts_owner_live_unique
  ON greenfield_thoughts (owner_actor_id)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_thoughts_rail_idx
  ON greenfield_thoughts (created_at DESC, thought_id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_thoughts_expiry_idx
  ON greenfield_thoughts (expires_at)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_thoughts_tombstone_idx
  ON greenfield_thoughts (deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE TABLE greenfield_thought_reactions (
  thought_id TEXT NOT NULL
    REFERENCES greenfield_thoughts(thought_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  emoji TEXT NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (thought_id, actor_id)
);

CREATE INDEX greenfield_thought_reactions_thought_idx
  ON greenfield_thought_reactions (thought_id, updated_at DESC, actor_id DESC);

-- Reports: a thought is reportable through the existing POST /v1/reports
-- surface (the 036/046/121/150 pattern), with a real existence check and
-- soft-delete removal in the moderation repository.
ALTER TABLE reports DROP CONSTRAINT reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'live-stream', 'profile_media', 'thought', 'other'));

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_thoughts, greenfield_thought_reactions TO modula_api;
-- The worker only runs the retention purge; reactions go by CASCADE.
GRANT SELECT, DELETE ON greenfield_thoughts TO modula_worker;
GRANT SELECT ON greenfield_thoughts, greenfield_thought_reactions TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '223')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
