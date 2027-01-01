-- 188: Tempo Chat (spec v1, 2026-12-19) — a 1:1 conversation kind with a
-- hard expiry picked at creation (1h / 3h / 24h, validated in the service).
-- When the timer runs out the whole conversation is hard-deleted for both
-- parties (messages, media bindings, receipts/memberships): no soft delete,
-- no grace copy. A keep request from one side converts the conversation to
-- an ordinary direct chat ONLY when the other side confirms; the conversion
-- clears the timer in the same update that flips the kind, so a one-sided
-- save is impossible at the data layer too.
--
-- The tempo_* columns live on the conversation row: expires_at is the single
-- source of truth for the sweeper, warning_sent_at makes the T-5-minute
-- warning fire exactly once, and the keep pair records the outstanding
-- handshake. The shape check keeps the columns meaningful: a tempo row
-- always carries an expiry, and a non-tempo row never carries tempo state
-- (the keep-confirm update flips kind and clears all four columns together).

ALTER TABLE greenfield_conversations
  DROP CONSTRAINT greenfield_conversations_kind_check,
  ADD CONSTRAINT greenfield_conversations_kind_check
    CHECK (kind IN ('direct', 'inmail', 'group', 'call_room', 'tempo')),
  ADD COLUMN tempo_expires_at TIMESTAMPTZ,
  ADD COLUMN tempo_warning_sent_at TIMESTAMPTZ,
  ADD COLUMN tempo_keep_requested_by_actor_id TEXT REFERENCES actors(id),
  ADD COLUMN tempo_keep_requested_at TIMESTAMPTZ,
  ADD CONSTRAINT greenfield_conversations_tempo_shape_check CHECK (
    (kind = 'tempo' AND tempo_expires_at IS NOT NULL)
    OR (kind <> 'tempo' AND tempo_expires_at IS NULL AND tempo_warning_sent_at IS NULL
        AND tempo_keep_requested_by_actor_id IS NULL AND tempo_keep_requested_at IS NULL)
  );

-- The sweeper's only access path: due and nearly-due tempo rows, oldest first.
CREATE INDEX greenfield_conversations_tempo_expiry_idx
  ON greenfield_conversations (tempo_expires_at)
  WHERE kind = 'tempo';

INSERT INTO public.schema_metadata (key, value) VALUES ('schema_version', '225')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = pg_catalog.now();
