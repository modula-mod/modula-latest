-- 127_newsroom_phase2_review (down)
--
-- Drops the admin-review columns and restores schema version 126.
-- Review state is re-creatable (a pending note is reviewed again; an
-- approved note is approved again by the up migration's default), so
-- dropping it on downgrade loses nothing durable.

ALTER TABLE greenfield_newsroom_editions
  DROP COLUMN IF EXISTS reviewed_at,
  DROP COLUMN IF EXISTS reviewed_by_account_id,
  DROP COLUMN IF EXISTS review_note,
  DROP COLUMN IF EXISTS review_status;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '126')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
