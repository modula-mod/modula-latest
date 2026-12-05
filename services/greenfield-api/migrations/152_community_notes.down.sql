-- 152_community_notes (down)
--
-- Drops the community-note tables and their event-schema registry
-- rows and restores schema version 140. Community notes are
-- user-created content: dropping them loses the notes and their
-- ratings. The open dataset served from these tables goes with them;
-- re-creating a note after a downgrade starts its bridging history
-- from zero.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'community-note.created',
    'community-note.rated',
    'community-note.status-changed',
    'community-note.deleted'
  );

DROP TABLE IF EXISTS greenfield_community_note_ratings;
DROP TABLE IF EXISTS greenfield_community_notes;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '140')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
