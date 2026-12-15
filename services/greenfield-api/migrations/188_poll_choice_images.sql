-- 188_poll_choice_images: one optional image per post-poll choice (find 405).
--
-- PROVISIONAL NUMBER: 188 is queued behind the active tip 187 and other
-- open work also holds provisional numbers, so renumber this pair (and the
-- schema_version writes) to the next free number if another 188 lands
-- first. The CI migration-sequence gate is the arbiter at merge time.
--
-- A choice image is an ordinary ready image attachment bound inside the
-- poll-create transaction (attached_at set there, so it can never be bound
-- twice), with alt text required whenever an image is present: the pair
-- is either both NULL (the original text-only choice) or both set, with
-- 1-500 characters of non-blank alt text. The partial unique index makes
-- an attachment a choice image at most once anywhere, which also covers
-- uniqueness across one poll. Deleting the post still cascades poll and
-- options (migration 137); the attachment row itself is not cascaded.
--
-- Atlas: no new table; R-post-poll-options already classifies the table
-- (public / replicable, only options of polls of public posts replicate).
-- Grants are table-level from 137, so the new columns need none.

ALTER TABLE greenfield_post_poll_options
  ADD COLUMN image_attachment_id TEXT REFERENCES attachments(attachment_id),
  ADD COLUMN image_alt_text TEXT,
  ADD CONSTRAINT greenfield_post_poll_options_image_pair_check CHECK (
    (image_attachment_id IS NULL AND image_alt_text IS NULL)
    OR (
      image_attachment_id IS NOT NULL
      AND image_alt_text IS NOT NULL
      AND char_length(image_alt_text) BETWEEN 1 AND 500
      AND char_length(btrim(image_alt_text)) >= 1
    )
  );

CREATE UNIQUE INDEX greenfield_post_poll_options_image_idx
  ON greenfield_post_poll_options (image_attachment_id)
  WHERE image_attachment_id IS NOT NULL;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
