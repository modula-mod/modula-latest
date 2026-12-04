-- 137_post_polls (down)
--
-- Drops the post-poll tables and their event-schema registry rows and
-- restores schema version 136. Post polls are user-created content:
-- dropping them loses the polls, their options and their votes.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'post.poll-created',
    'post.poll-voted',
    'post.poll-updated'
  );

DROP TABLE IF EXISTS greenfield_post_poll_votes;
DROP TABLE IF EXISTS greenfield_post_poll_options;
DROP TABLE IF EXISTS greenfield_post_polls;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '136')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
