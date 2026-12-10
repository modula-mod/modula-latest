-- Drafts Sync programme (DESIGN ~/workspace/drafts-sync/DESIGN.md §3):
-- server contracts for the two draft families that were local-only —
-- In-Mail drafts and Story drafts. Shapes mirror migration 087
-- (greenfield_post_drafts): owner scoping by actor, soft-delete
-- tombstones, integer revision counter, partial unique idempotency
-- index, owner list index, single-binding attachment rules.

CREATE TABLE greenfield_inmail_drafts (
  draft_id TEXT PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  idempotency_key TEXT,
  recipients JSONB NOT NULL DEFAULT '[]',
  subject TEXT CHECK (subject IS NULL OR char_length(subject) <= 180),
  body TEXT NOT NULL DEFAULT '' CHECK (char_length(body) <= 20000),
  thread_id TEXT,
  reply_to_message_id TEXT,
  state TEXT NOT NULL DEFAULT 'editing' CHECK (state IN ('editing','sent')),
  sent_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((state = 'editing' AND sent_message_id IS NULL)
      OR (state = 'sent' AND sent_message_id IS NOT NULL))
);

CREATE UNIQUE INDEX greenfield_inmail_drafts_idempotency_unique
  ON greenfield_inmail_drafts (owner_actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX greenfield_inmail_drafts_owner_list_idx
  ON greenfield_inmail_drafts (owner_actor_id, updated_at DESC, draft_id DESC)
  WHERE deleted_at IS NULL AND state = 'editing';

CREATE TABLE greenfield_inmail_draft_attachments (
  draft_id TEXT NOT NULL REFERENCES greenfield_inmail_drafts(draft_id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL REFERENCES attachments(attachment_id),
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (draft_id, attachment_id),
  UNIQUE (draft_id, position),
  UNIQUE (attachment_id)
);

CREATE TABLE greenfield_story_drafts (
  draft_id TEXT PRIMARY KEY,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  idempotency_key TEXT,
  media_attachment_id TEXT NOT NULL REFERENCES attachments(attachment_id),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('image','video')),
  overlay_schema_version INTEGER NOT NULL CHECK (overlay_schema_version > 0),
  overlay_document JSONB NOT NULL DEFAULT '{}',
  visibility TEXT CHECK (visibility IS NULL OR visibility IN ('public','followers','close')),
  state TEXT NOT NULL DEFAULT 'editing' CHECK (state IN ('editing','published')),
  published_story_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((state = 'editing' AND published_story_id IS NULL)
      OR (state = 'published' AND published_story_id IS NOT NULL))
);

CREATE UNIQUE INDEX greenfield_story_drafts_idempotency_unique
  ON greenfield_story_drafts (owner_actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX greenfield_story_drafts_owner_list_idx
  ON greenfield_story_drafts (owner_actor_id, updated_at DESC, draft_id DESC)
  WHERE deleted_at IS NULL AND state = 'editing';
-- One live story draft per attachment (087's single-binding rule). Partial
-- on deleted_at so a soft-deleted draft frees its media for a new draft;
-- published drafts keep the binding, and publish also claims the
-- attachment (attached_at), so published media can never be rebound.
CREATE UNIQUE INDEX greenfield_story_drafts_media_unique
  ON greenfield_story_drafts (media_attachment_id)
  WHERE deleted_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_inmail_drafts,
  greenfield_inmail_draft_attachments,
  greenfield_story_drafts
TO modula_api;

-- The worker runs the retention sweeps (tombstone purge + abandoned-draft
-- expiry), so it needs UPDATE/DELETE in addition to SELECT.
GRANT SELECT, UPDATE, DELETE ON
  greenfield_inmail_drafts,
  greenfield_inmail_draft_attachments,
  greenfield_story_drafts
TO modula_worker;

-- The same sweep also expires 180-day-old post drafts (087 tables):
-- it DELETEs their content rows and UPDATEs the draft row. Migration 087
-- granted the worker only SELECT on those tables, so the post-draft leg
-- needs its own grants here.
GRANT UPDATE ON greenfield_post_drafts TO modula_worker;
GRANT DELETE ON greenfield_post_draft_content TO modula_worker;

GRANT SELECT ON
  greenfield_inmail_drafts,
  greenfield_inmail_draft_attachments,
  greenfield_story_drafts
TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '173')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
