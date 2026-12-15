-- 188 down: drop the poll choice image binding. The bindings are lost;
-- attachment rows keep their attached_at, the same treatment the 156
-- article down migration gives its header images.

DROP INDEX IF EXISTS greenfield_post_poll_options_image_idx;

ALTER TABLE greenfield_post_poll_options
  DROP CONSTRAINT IF EXISTS greenfield_post_poll_options_image_pair_check,
  DROP COLUMN IF EXISTS image_alt_text,
  DROP COLUMN IF EXISTS image_attachment_id;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
