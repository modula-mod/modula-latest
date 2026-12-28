-- PROVISIONAL migration number 188 (finds 495/497, 2026-12-15): renumber in
-- the merge train against the then-current tip. Do not apply by number alone.
-- 495: hint packs themselves live in the reviewed Gubic submission manifest,
-- bound to the exact game version; only private reveal state is stored here.
-- 497: placements are rows separate from note content. One note record, many
-- equal homes, no original, no duplicated content.

CREATE TABLE greenfield_gubic_hint_reveals (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  game_id TEXT NOT NULL,
  game_version TEXT NOT NULL CHECK (char_length(game_version) BETWEEN 1 AND 80),
  objective_id TEXT NOT NULL CHECK (objective_id ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  revealed_count INTEGER NOT NULL CHECK (revealed_count BETWEEN 1 AND 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, game_id, game_version, objective_id)
);

CREATE TABLE greenfield_vault_note_placements (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  note_record_id TEXT NOT NULL REFERENCES greenfield_module_records(record_id) ON DELETE CASCADE,
  folder_record_id TEXT NOT NULL REFERENCES greenfield_module_records(record_id) ON DELETE CASCADE,
  sharing_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, note_record_id, folder_record_id),
  CHECK (note_record_id <> folder_record_id)
);
CREATE INDEX greenfield_vault_note_placements_folder_idx
  ON greenfield_vault_note_placements(account_id, folder_record_id, created_at);

-- Backfill the legacy single data.folderId as one equal placement, only where
-- the folder is the same account's live Vault folder. The JSON field is left
-- untouched for older clients; it is no longer the privileged original.
INSERT INTO greenfield_vault_note_placements (account_id, note_record_id, folder_record_id)
SELECT n.account_id, n.record_id, f.record_id
FROM greenfield_module_records n
JOIN greenfield_module_records f
  ON f.record_id = COALESCE(
       n.data #>> '{folderId,record,recordId}',
       CASE WHEN jsonb_typeof(n.data -> 'folderId') = 'string' THEN n.data ->> 'folderId' END)
 AND f.account_id = n.account_id
 AND f.module_id = n.module_id
 AND f.collection = 'folder'
 AND f.deleted_at IS NULL
WHERE n.module_id = 'digital.modula.vault-notes'
  AND n.collection = 'note'
  AND n.deleted_at IS NULL
  AND n.record_id <> f.record_id
ON CONFLICT DO NOTHING;

REVOKE ALL ON greenfield_gubic_hint_reveals, greenfield_vault_note_placements FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_gubic_hint_reveals, greenfield_vault_note_placements TO modula_api;
GRANT SELECT ON greenfield_gubic_hint_reveals, greenfield_vault_note_placements TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
