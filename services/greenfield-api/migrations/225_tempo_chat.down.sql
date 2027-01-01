-- Never delete conversations to roll back the schema.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM greenfield_conversations WHERE kind = 'tempo') THEN
    RAISE EXCEPTION 'Cannot roll back migration 225 while tempo conversations exist';
  END IF;
END $$;

DROP INDEX greenfield_conversations_tempo_expiry_idx;

ALTER TABLE greenfield_conversations
  DROP CONSTRAINT greenfield_conversations_tempo_shape_check,
  DROP COLUMN tempo_expires_at,
  DROP COLUMN tempo_warning_sent_at,
  DROP COLUMN tempo_keep_requested_by_actor_id,
  DROP COLUMN tempo_keep_requested_at,
  DROP CONSTRAINT greenfield_conversations_kind_check,
  ADD CONSTRAINT greenfield_conversations_kind_check
    CHECK (kind IN ('direct', 'inmail', 'group', 'call_room'));

INSERT INTO public.schema_metadata (key, value) VALUES ('schema_version', '224')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = pg_catalog.now();
