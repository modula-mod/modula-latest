-- 149_post_scheduling_drafts_edits (down)
--
-- Drops the scheduled-post tables and the edit-history table, removes the
-- Edited-label columns from posts, and restores schema version 148.
-- Scheduled posts and edit history are user-created content: dropping them
-- loses pending/sent scheduled posts and the history of post edits.
-- Published posts themselves are untouched.

DROP TABLE IF EXISTS greenfield_scheduled_post_content;
DROP TABLE IF EXISTS greenfield_scheduled_posts;
DROP TABLE IF EXISTS greenfield_post_edits;

ALTER TABLE posts
  DROP COLUMN IF EXISTS edited_at,
  DROP COLUMN IF EXISTS edit_count;

-- Only the grants this migration added are revoked: the worker keeps the
-- SELECT on posts (migration 002) and SELECT on post_content (057).
REVOKE INSERT, UPDATE ON posts FROM modula_worker;
REVOKE INSERT ON post_content FROM modula_worker;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '148')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
