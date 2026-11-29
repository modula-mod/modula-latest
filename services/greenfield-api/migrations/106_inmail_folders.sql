-- 106: In-Mail folders — system folders + inbox category tabs + Important
-- flag + user-created nestable custom folders, per thread per viewer.
--
-- In-Mail threads live on greenfield_conversations (kind = 'inmail') with
-- per-viewer state on greenfield_conversation_members. Folder state is
-- per-viewer, so it lives on the member row — the same place archived_at
-- (075), pinned_at and notify_level (097) already live. One folder per
-- thread per viewer: the member row holds exactly one inmail_folder value.
--
-- Custom folders are a separate per-actor table (mirroring
-- greenfield_chat_folders from 097). A member row points at a custom
-- folder by its UUID, or at one of the six system folder names:
--   inbox, sent, drafts, spam, trash, archive.
-- 'all' (All Mail) is a view, not a stored folder: everything except
-- spam and trash. Important is a boolean flag, not a folder. Category
-- tabs (primary/social/promotions/updates/forums) apply inside the
-- inbox only; NULL reads as 'primary'.
--
-- Lifecycle rules enforced by the service (not by triggers):
--   * compose puts the sender's row in 'sent' and the recipient's in 'inbox';
--   * moving to 'trash' stamps inmail_trashed_at; leaving trash clears it;
--   * the trash purge (service sweep, 30 days) deletes the trashed member
--     row, and the thread itself only once no member rows remain.
-- Drafts has no server create path yet (In-Mail drafts are local-only),
-- so the folder exists for filtering and stays empty until one lands.
--
-- Every change here is additive (new table + defaulted columns), so the
-- down script is a plain rollback like 097's — unlike 093–095, reverting
-- 106 reintroduces no known race.

ALTER TABLE greenfield_conversation_members
  ADD COLUMN inmail_folder TEXT NOT NULL DEFAULT 'inbox'
    CHECK (
      inmail_folder IN ('inbox', 'sent', 'drafts', 'spam', 'trash', 'archive')
      OR inmail_folder ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
  ADD COLUMN inmail_category TEXT
    CHECK (inmail_category IS NULL OR inmail_category IN ('primary', 'social', 'promotions', 'updates', 'forums')),
  ADD COLUMN inmail_important BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN inmail_trashed_at TIMESTAMPTZ;

-- ---- custom folders (per actor, nestable, coloured) ----------------------
CREATE TABLE greenfield_inmail_folders (
  folder_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  parent_folder_id TEXT REFERENCES greenfield_inmail_folders(folder_id) ON DELETE CASCADE,
  colour TEXT CHECK (colour IS NULL OR colour ~ '^#[0-9a-fA-F]{6}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (parent_folder_id IS NULL OR parent_folder_id <> folder_id)
);
CREATE INDEX greenfield_inmail_folders_actor_idx
  ON greenfield_inmail_folders (actor_id, parent_folder_id, created_at);

-- Folder-scoped thread lookup + the trash purge scan.
CREATE INDEX greenfield_conversation_members_actor_inmail_folder_idx
  ON greenfield_conversation_members (actor_id, inmail_folder);
CREATE INDEX greenfield_conversation_members_inmail_trash_idx
  ON greenfield_conversation_members (inmail_trashed_at)
  WHERE inmail_folder = 'trash';

GRANT SELECT, INSERT, UPDATE, DELETE ON
  greenfield_inmail_folders
  TO modula_api, modula_worker;
GRANT SELECT ON
  greenfield_inmail_folders
  TO modula_backup;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '106')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
