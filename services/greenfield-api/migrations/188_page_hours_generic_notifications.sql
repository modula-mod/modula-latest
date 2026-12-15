-- 188_page_hours_generic_notifications (PROVISIONAL number: renumber at
-- merge, several branches hold 188; finds 453 and 455).
--
-- 453: a Company/Page identity may publish opening hours in its own
-- IANA time zone plus an owner-written away line. Hours are validated
-- in the API (weekly intervals, date overrides, no overlaps, no
-- interval wrapping a date) and re-validated on read; open-now is
-- derived, never stored, so it cannot go stale in the row. The away
-- line is published text shown while closed. Nothing sends it: there
-- is deliberately no server auto-reply, so an encrypted chat can
-- never receive one and no customer is answered by a bot pretending
-- to be a person.
--
-- 455: the per-chat notification level gains 'generic' -- notify, but
-- name nobody and quote nothing. The phone sets it when a chat is
-- locked there; the server is told the level, never that the chat is
-- locked.

ALTER TABLE greenfield_pages
  ADD COLUMN hours JSONB,
  ADD COLUMN away_message TEXT CHECK (away_message IS NULL OR char_length(btrim(away_message)) BETWEEN 1 AND 500);

-- The 097 check was inline and unnamed, so find it by what it checks
-- rather than guessing the name Postgres gave it.
DO $$
DECLARE
  existing TEXT;
BEGIN
  SELECT conname INTO existing
  FROM pg_constraint
  WHERE conrelid = 'greenfield_conversation_members'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%notify_level%';
  IF existing IS NOT NULL THEN
    EXECUTE format('ALTER TABLE greenfield_conversation_members DROP CONSTRAINT %I', existing);
  END IF;
END $$;

ALTER TABLE greenfield_conversation_members
  ADD CONSTRAINT greenfield_conversation_members_notify_level_check
  CHECK (notify_level IN ('all', 'mentions', 'generic', 'none'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
