-- 188 (provisional): reusable call links with a silent approval lobby
-- (find 476) and checklist chat messages with item replies (find 477).
--
-- A call link owns a conversation of kind 'call_room'. That kind is
-- deliberately outside every chat list and the messaging membership gate
-- (direct/group/inmail only), so a room is never a permanent group chat;
-- it exists so the proven group-call lifecycle, signalling tickets and
-- media credentials can be reused unchanged. Pending lobby people have
-- NO member row and NO call participant row, so they can obtain neither
-- a signalling ticket nor media credentials: the lobby is silent by
-- construction, not by client politeness. Only a SHA-256 hash of the
-- link token is stored. Nothing here claims end-to-end encryption.
--
-- A checklist is a real message row (kind 'checklist', body = title) so
-- ordering, unread, replies and deletion behave like any message. Items
-- have stable ids, soft deletion (item replies keep a tombstone), and
-- an append-only event history. Encrypted conversations are refused in
-- the service: there is no plaintext fallback.

ALTER TABLE greenfield_conversations DROP CONSTRAINT greenfield_conversations_kind_check;
ALTER TABLE greenfield_conversations
  ADD CONSTRAINT greenfield_conversations_kind_check
  CHECK (kind IN ('direct', 'inmail', 'group', 'call_room'));

ALTER TABLE greenfield_conversation_messages
  DROP CONSTRAINT greenfield_conversation_messages_message_kind_check;
ALTER TABLE greenfield_conversation_messages
  ADD CONSTRAINT greenfield_conversation_messages_message_kind_check
  CHECK (message_kind IN ('text', 'voice', 'media', 'checklist'));

CREATE TABLE greenfield_call_links (
  link_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL UNIQUE REFERENCES greenfield_conversations(conversation_id) ON DELETE CASCADE,
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  approval_required BOOLEAN NOT NULL DEFAULT TRUE,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_call_links_owner_idx ON greenfield_call_links(owner_actor_id, created_at DESC);

-- One remembered access row per person per link. 'removed' may ask again;
-- 'blocked' and 'denied' may not until the owner changes it.
CREATE TABLE greenfield_call_link_access (
  link_id TEXT NOT NULL REFERENCES greenfield_call_links(link_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'removed', 'blocked')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (link_id, actor_id)
);
CREATE INDEX greenfield_call_link_access_state_idx ON greenfield_call_link_access(link_id, state);

CREATE TABLE greenfield_message_checklists (
  message_id TEXT PRIMARY KEY REFERENCES greenfield_conversation_messages(message_id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES greenfield_conversations(conversation_id) ON DELETE CASCADE,
  creator_actor_id TEXT NOT NULL REFERENCES actors(id),
  can_add TEXT NOT NULL DEFAULT 'members' CHECK (can_add IN ('members', 'creator')),
  can_tick TEXT NOT NULL DEFAULT 'members' CHECK (can_tick IN ('members', 'creator')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE greenfield_message_checklist_items (
  item_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES greenfield_message_checklists(message_id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  added_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  completed_by_actor_id TEXT REFERENCES actors(id),
  completed_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT greenfield_checklist_item_completion_shape
    CHECK ((completed_at IS NULL) = (completed_by_actor_id IS NULL))
);
CREATE INDEX greenfield_message_checklist_items_message_idx
  ON greenfield_message_checklist_items(message_id, position, item_id);

-- The reply itself is a real text message whose reply_to_message_id is the
-- checklist message; this row pins it to one stable item.
CREATE TABLE greenfield_message_checklist_item_replies (
  reply_message_id TEXT PRIMARY KEY REFERENCES greenfield_conversation_messages(message_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES greenfield_message_checklist_items(item_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_message_checklist_item_replies_item_idx
  ON greenfield_message_checklist_item_replies(item_id, created_at);

CREATE TABLE greenfield_message_checklist_events (
  event_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES greenfield_message_checklists(message_id) ON DELETE CASCADE,
  item_id TEXT,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  event_type TEXT NOT NULL CHECK (event_type IN
    ('created', 'item_added', 'item_edited', 'item_completed', 'item_reopened', 'item_deleted', 'item_replied', 'permissions_changed', 'renamed')),
  revision INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_message_checklist_events_message_idx
  ON greenfield_message_checklist_events(message_id, revision);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_call_links, greenfield_call_link_access, greenfield_message_checklists,
  greenfield_message_checklist_items, greenfield_message_checklist_item_replies,
  greenfield_message_checklist_events TO modula_api, modula_worker;
GRANT SELECT ON
  greenfield_call_links, greenfield_call_link_access, greenfield_message_checklists,
  greenfield_message_checklist_items, greenfield_message_checklist_item_replies,
  greenfield_message_checklist_events TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
