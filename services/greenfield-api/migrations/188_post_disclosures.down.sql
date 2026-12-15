-- 188_post_disclosures down. Dropping these columns destroys author
-- declarations; only for a rollback before any client has written one.
ALTER TABLE posts
  DROP COLUMN IF EXISTS disclosure_ai_made,
  DROP COLUMN IF EXISTS disclosure_paid_partnership;
ALTER TABLE greenfield_post_drafts
  DROP COLUMN IF EXISTS disclosure_ai_made,
  DROP COLUMN IF EXISTS disclosure_paid_partnership;
ALTER TABLE greenfield_scheduled_posts
  DROP COLUMN IF EXISTS disclosure_ai_made,
  DROP COLUMN IF EXISTS disclosure_paid_partnership;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
