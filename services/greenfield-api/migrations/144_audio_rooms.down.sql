-- 144_audio_rooms (down)
--
-- Drops the audio-room tables and their event-schema registry rows and
-- restores schema version 143. Audio rooms are user-created content:
-- dropping them loses the rooms, their participants, reactions,
-- recordings and clips.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'audio-room.created',
    'audio-room.started',
    'audio-room.ended',
    'audio-room.speaker-invited',
    'audio-room.recording-started',
    'audio-room.recording-ready'
  );

DROP TABLE IF EXISTS greenfield_audio_room_signalling_tickets;
DROP TABLE IF EXISTS greenfield_audio_room_clips;
DROP TABLE IF EXISTS greenfield_audio_room_recordings;
DROP TABLE IF EXISTS greenfield_audio_room_reactions;
DROP TABLE IF EXISTS greenfield_audio_room_invites;
DROP TABLE IF EXISTS greenfield_audio_room_participants;
DROP TABLE IF EXISTS greenfield_audio_rooms;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '143')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
