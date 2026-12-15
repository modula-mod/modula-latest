-- 188 (PROVISIONAL): group topics (find 503).
--
-- Sequencing, plainly: main is at 187 and 188 is already claimed more than
-- once in flight, including the principals slice in PR 493, which is blocked
-- on a fenced tip this work does not touch. This number must be renumbered
-- to whatever is next when the queue settles; nothing here depends on any
-- other provisional migration.
--
-- General is topic_id IS NULL, which is where every existing message
-- already is: turning topics on rewrites no history and turning them off
-- deletes nothing. The composite foreign key makes a message in another
-- group's topic impossible in the database, not only in the service.
-- Topics exist only on a plaintext group, by check as well as by service:
-- an encrypted group must not gain a plaintext table naming its subjects.

ALTER TABLE greenfield_conversations
  ADD COLUMN topics_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT greenfield_conversations_topics_check
    CHECK (NOT topics_enabled OR (kind = 'group' AND encryption = 'plaintext'));

CREATE TABLE greenfield_conversation_topics (
  topic_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES greenfield_conversations(conversation_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  icon TEXT CHECK (icon IS NULL OR char_length(icon) BETWEEN 1 AND 16),
  pinned_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (conversation_id, topic_id),
  CHECK (lower(name) <> 'general')
);
CREATE UNIQUE INDEX greenfield_conversation_topics_name_unique
  ON greenfield_conversation_topics(conversation_id, lower(name));
CREATE INDEX greenfield_conversation_topics_list_idx
  ON greenfield_conversation_topics(conversation_id, pinned_at DESC NULLS LAST, created_at ASC);

ALTER TABLE greenfield_conversation_messages
  ADD COLUMN topic_id TEXT,
  ADD CONSTRAINT greenfield_conversation_messages_topic_fk
    FOREIGN KEY (conversation_id, topic_id)
    REFERENCES greenfield_conversation_topics(conversation_id, topic_id);
CREATE INDEX greenfield_conversation_messages_topic_idx
  ON greenfield_conversation_messages(conversation_id, topic_id, created_at DESC, message_id DESC);

-- One member's state for one stream. topic_id NULL is General, so the two
-- cases need two partial unique indexes. notify_level NULL means no choice
-- here, follow the group -- not the same as choosing the group's level.
CREATE TABLE greenfield_conversation_topic_state (
  conversation_id TEXT NOT NULL REFERENCES greenfield_conversations(conversation_id) ON DELETE CASCADE,
  topic_id TEXT,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  last_read_at TIMESTAMPTZ,
  notify_level TEXT CHECK (notify_level IS NULL OR notify_level IN ('all', 'mentions', 'none')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (conversation_id, topic_id)
    REFERENCES greenfield_conversation_topics(conversation_id, topic_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX greenfield_conversation_topic_state_general_unique
  ON greenfield_conversation_topic_state(conversation_id, actor_id) WHERE topic_id IS NULL;
CREATE UNIQUE INDEX greenfield_conversation_topic_state_topic_unique
  ON greenfield_conversation_topic_state(conversation_id, topic_id, actor_id) WHERE topic_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_conversation_topics, greenfield_conversation_topic_state
  TO modula_api, modula_worker;
GRANT SELECT ON
  greenfield_conversation_topics, greenfield_conversation_topic_state
  TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
