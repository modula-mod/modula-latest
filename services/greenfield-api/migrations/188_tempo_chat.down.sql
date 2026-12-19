-- 188 down: remove Tempo Chat. A tempo conversation cannot be represented
-- before 188, so live tempo rows are deleted outright (hard expiry is their
-- defining property); kept/converted chats are already kind='direct' and
-- survive untouched. Then the tempo state, the index and the widened kind
-- check go away.

DROP INDEX greenfield_conversations_tempo_expiry_idx;

DELETE FROM greenfield_conversations WHERE kind = 'tempo';

ALTER TABLE greenfield_conversations
  DROP CONSTRAINT greenfield_conversations_tempo_shape_check,
  DROP COLUMN tempo_expires_at,
  DROP COLUMN tempo_warning_sent_at,
  DROP COLUMN tempo_keep_requested_by_actor_id,
  DROP COLUMN tempo_keep_requested_at,
  DROP CONSTRAINT greenfield_conversations_kind_check,
  ADD CONSTRAINT greenfield_conversations_kind_check
    CHECK (kind IN ('direct', 'inmail', 'group'));

INSERT INTO public.schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = pg_catalog.now();
