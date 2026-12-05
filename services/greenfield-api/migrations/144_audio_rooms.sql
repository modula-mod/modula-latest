-- 144_audio_rooms: live audio rooms (P5, X Spaces model).
--
-- A user starts an audio room; others listen; speakers can be invited
-- to talk (host + co-hosts + speakers share 13 speaking seats, X model);
-- listeners are unlimited; a room can be scheduled, recorded and clipped.
-- The media plane reuses the calls infrastructure (migration 090):
-- TURN credentials come from the same TURN config (iceServersFor /
-- turnCredentials in domains/calls/policy.ts) and the signalling socket
-- reuses the shared CallSignallingHub with room-scoped tickets
-- (greenfield_audio_room_signalling_tickets mirrors
-- greenfield_call_signalling_tickets; the calls ticket table FKs to
-- greenfield_calls so it cannot carry room tickets).
--
-- Recording is metadata-first: start/stop bracket a recording row and
-- complete stores the uploaded audio object's storage key, duration and
-- size. No audio bytes flow through the API; the client (or a future
-- egress worker, cf. P1 LiveKit) uploads the recording to object storage
-- and hands the key back. Clips are (start_ms, end_ms) windows over a
-- ready recording.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the tables loses the rooms, participants,
-- reactions, recordings and clips; the down migration drops them and
-- the chain falls back to 143.
--
-- Atlas: R-audio-rooms (public / replicable), R-audio-room-participants
-- (account-private / replicable, edges), R-audio-room-invites
-- (account-private / replicable), R-audio-room-reactions
-- (public / replicable, counts only), R-audio-room-recordings
-- (public / replicable, metadata), R-audio-room-clips (public /
-- replicable), R-audio-room-signalling-tickets (secret /
-- non-replicable) in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_audio_rooms (
  room_id UUID PRIMARY KEY,
  host_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 140),
  description TEXT CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'ended', 'cancelled')),
  scheduled_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  recording_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX greenfield_audio_rooms_live_idx
  ON greenfield_audio_rooms (status, created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_audio_rooms_host_idx
  ON greenfield_audio_rooms (host_actor_id, created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX greenfield_audio_rooms_scheduled_idx
  ON greenfield_audio_rooms (scheduled_at)
  WHERE deleted_at IS NULL AND status = 'scheduled';

CREATE TABLE greenfield_audio_room_participants (
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  role TEXT NOT NULL DEFAULT 'listener' CHECK (role IN ('host', 'co_host', 'speaker', 'listener')),
  state TEXT NOT NULL DEFAULT 'joined' CHECK (state IN ('joined', 'left', 'removed')),
  hand_raised BOOLEAN NOT NULL DEFAULT FALSE,
  muted_by_host BOOLEAN NOT NULL DEFAULT FALSE,
  credential_window_started_at TIMESTAMPTZ,
  credential_window_count INTEGER NOT NULL DEFAULT 0 CHECK (credential_window_count >= 0),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, actor_id)
);

CREATE INDEX greenfield_audio_room_participants_speaking_idx
  ON greenfield_audio_room_participants (room_id, role)
  WHERE state = 'joined' AND role IN ('host', 'co_host', 'speaker');

CREATE TABLE greenfield_audio_room_invites (
  invite_id UUID PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  invited_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  role TEXT NOT NULL CHECK (role IN ('co_host', 'speaker')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_audio_room_invites_pending_idx
  ON greenfield_audio_room_invites (room_id, actor_id, status)
  WHERE status = 'pending';

CREATE TABLE greenfield_audio_room_reactions (
  reaction_id UUID PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  kind TEXT NOT NULL CHECK (kind IN ('love', 'applause', 'fire', 'celebrate', 'thumbs_up', 'laugh')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_audio_room_reactions_room_idx
  ON greenfield_audio_room_reactions (room_id, created_at DESC);

CREATE TABLE greenfield_audio_room_recordings (
  recording_id UUID PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'ready', 'failed')),
  storage_key TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  size_bytes BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_audio_room_recordings_room_idx
  ON greenfield_audio_room_recordings (room_id, created_at DESC);

CREATE TABLE greenfield_audio_room_clips (
  clip_id UUID PRIMARY KEY,
  recording_id UUID NOT NULL REFERENCES greenfield_audio_room_recordings(recording_id) ON DELETE CASCADE,
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  creator_actor_id TEXT NOT NULL REFERENCES actors(id),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 140),
  start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
  storage_key TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'processing')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_audio_room_clips_room_idx
  ON greenfield_audio_room_clips (room_id, created_at DESC);

CREATE TABLE greenfield_audio_room_signalling_tickets (
  ticket_id UUID PRIMARY KEY,
  ticket_hash TEXT NOT NULL UNIQUE,
  room_id UUID NOT NULL REFERENCES greenfield_audio_rooms(room_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  session_id TEXT NOT NULL,
  device_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_audio_room_signalling_tickets_hash_idx
  ON greenfield_audio_room_signalling_tickets (ticket_hash);

WITH registry(event_type, aggregate_type, classification, replay_policy) AS (
  VALUES
    ('audio-room.created','audioRoom','internal','guarded-idempotent'),
    ('audio-room.started','audioRoom','internal','guarded-idempotent'),
    ('audio-room.ended','audioRoom','internal','guarded-idempotent'),
    ('audio-room.speaker-invited','audioRoomInvite','internal','guarded-idempotent'),
    ('audio-room.recording-started','audioRoomRecording','internal','guarded-idempotent'),
    ('audio-room.recording-ready','audioRoomRecording','internal','guarded-idempotent')
)
INSERT INTO greenfield_event_schema_registry (
  event_type, event_version, owner, aggregate_type, json_schema,
  compatibility_policy, retention_policy, data_classification,
  permitted_subscribers, replay_policy, lifecycle_state, created_at, updated_at
)
SELECT
  event_type,
  '1.0.0',
  'audio-rooms',
  aggregate_type,
  jsonb_build_object(
    '$schema', 'https://json-schema.org/draft/2020-12/schema',
    'type', 'object',
    'additionalProperties', true,
    'description', event_type || ' payload'
  ),
  'backward-compatible-additive',
  'standard-social-retention',
  classification,
  '["greenfield.audit","greenfield.notifications","greenfield.analytics"]'::jsonb,
  replay_policy,
  'active',
  NOW(),
  NOW()
FROM registry
ON CONFLICT (event_type, event_version) DO UPDATE SET
  owner = EXCLUDED.owner,
  aggregate_type = EXCLUDED.aggregate_type,
  json_schema = EXCLUDED.json_schema,
  compatibility_policy = EXCLUDED.compatibility_policy,
  retention_policy = EXCLUDED.retention_policy,
  data_classification = EXCLUDED.data_classification,
  permitted_subscribers = EXCLUDED.permitted_subscribers,
  replay_policy = EXCLUDED.replay_policy,
  lifecycle_state = EXCLUDED.lifecycle_state,
  updated_at = NOW();

REVOKE ALL ON greenfield_audio_rooms FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_rooms TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_rooms TO modula_api;

REVOKE ALL ON greenfield_audio_room_participants FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_participants TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_participants TO modula_api;

REVOKE ALL ON greenfield_audio_room_invites FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_invites TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_invites TO modula_api;

REVOKE ALL ON greenfield_audio_room_reactions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_reactions TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_reactions TO modula_api;

REVOKE ALL ON greenfield_audio_room_recordings FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_recordings TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_recordings TO modula_api;

REVOKE ALL ON greenfield_audio_room_clips FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_clips TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_clips TO modula_api;

REVOKE ALL ON greenfield_audio_room_signalling_tickets FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_audio_room_signalling_tickets TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_audio_room_signalling_tickets TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '144')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
