-- 188_identity_media (PROVISIONAL number: several open PRs claim 188 while
-- server merging is held; renumber at merge time and re-check the
-- schema_version writes in both files).
--
-- Dedicated identity picture/cover history, deliberately NOT post reuse:
-- greenfield_reactions / greenfield_comments have a NOT NULL post FK, and
-- an avatar is not a post. One row per picture or cover a person has used
-- (still image, GIF or short video attachment), flat comments and the
-- same six reaction types posts carry, keyed to the item itself.
--
-- profile_media (058) stays the current pointer, one row per profile+kind;
-- profiles.avatar_url / cover_url stay a STILL url for old clients (the
-- preview derivative for a GIF or a video). Replacing a picture keeps the
-- old item and its attachment's attached_at, so orphan cleanup can never
-- take history bytes; unsetting the current picture keeps the history;
-- deleting an item is a separate, explicit soft delete. External-URL
-- identities (PATCH avatarUri) get no items: nothing is invented for a
-- picture this server does not hold.
--
-- The backfill is one item per existing profile_media row, created_at =
-- the binding's updated_at (the last time that pointer was set; earlier
-- history was never recorded and is not fabricated here).
--
-- Visibility is not stored per item: an item inherits its profile's
-- viewer rule and blocks at read time, exactly as the current binding
-- already does in canViewAttachment.

CREATE TABLE greenfield_profile_media_items (
  item_id UUID PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('avatar', 'cover')),
  -- One attachment is one identity picture, ever: binding requires an
  -- unbound attachment, so history can never share bytes with a post,
  -- a comment or another identity.
  attachment_id TEXT NOT NULL UNIQUE REFERENCES attachments(attachment_id),
  alt_text TEXT CHECK (alt_text IS NULL OR char_length(alt_text) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX greenfield_profile_media_items_profile_idx
  ON greenfield_profile_media_items (profile_id, kind, created_at DESC, item_id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_profile_media_reactions (
  item_id UUID NOT NULL REFERENCES greenfield_profile_media_items(item_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES actors(id),
  reaction_type TEXT NOT NULL CHECK (reaction_type IN ('like','love','celebrate','insightful','support','funny')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (item_id, actor_id)
);

CREATE TABLE greenfield_profile_media_comments (
  comment_id UUID PRIMARY KEY,
  item_id UUID NOT NULL REFERENCES greenfield_profile_media_items(item_id) ON DELETE CASCADE,
  author_actor_id TEXT NOT NULL REFERENCES actors(id),
  -- Flat in v1: no parent column, so no reply tree is implied.
  text TEXT NOT NULL CHECK (char_length(text) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  -- A live comment has words; a deleted one is cleared to ''.
  CHECK (deleted_at IS NOT NULL OR char_length(btrim(text)) > 0)
);

CREATE INDEX greenfield_profile_media_comments_item_idx
  ON greenfield_profile_media_comments (item_id, created_at ASC, comment_id ASC)
  WHERE deleted_at IS NULL;

INSERT INTO greenfield_profile_media_items (item_id, profile_id, kind, attachment_id, alt_text, created_at, deleted_at)
SELECT gen_random_uuid(), profile_id, kind, attachment_id, NULL, updated_at, NULL
FROM profile_media
ON CONFLICT (attachment_id) DO NOTHING;

-- A picture can be saved and reported through the existing stores, and
-- the identity page gains its own Pictures built-in tab (materialised
-- lazily by ProfileTabsService, like every other built-in).
ALTER TABLE greenfield_saved_items DROP CONSTRAINT IF EXISTS greenfield_saved_items_item_type_check;
ALTER TABLE greenfield_saved_items ADD CONSTRAINT greenfield_saved_items_item_type_check
  CHECK (item_type IN ('post', 'module', 'record', 'profile_media'));

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'live-stream', 'profile_media', 'other'));

ALTER TABLE greenfield_profile_tabs DROP CONSTRAINT IF EXISTS greenfield_profile_tabs_builtin_key_check;
ALTER TABLE greenfield_profile_tabs ADD CONSTRAINT greenfield_profile_tabs_builtin_key_check
  CHECK (builtin_key IS NULL OR builtin_key IN ('posts','media','pictures','video','modules','saved'));

REVOKE ALL ON greenfield_profile_media_items, greenfield_profile_media_reactions, greenfield_profile_media_comments FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_profile_media_items, greenfield_profile_media_reactions, greenfield_profile_media_comments TO modula_api;
GRANT SELECT ON greenfield_profile_media_items, greenfield_profile_media_reactions, greenfield_profile_media_comments TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
