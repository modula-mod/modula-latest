-- 141_forge_draft_assets
--
-- Forge draft opening-media uploads (follow-up to #353): the link table
-- between a Forge draft and the content-addressed blobs its declared
-- opening media resolves to.
--
-- * forge_draft_assets — one row per (draft, opening slot). A slot is the
--   JSON path of the declared asset inside the draft's grouped `opening`
--   section, e.g. `splash.media` or `intro.steps[0].image` (the same
--   paths collectOpeningAssets reports, minus the `$.opening.` prefix).
--   The row records which blob fills the slot; the blob itself lives in
--   greenfield_release_asset_blobs (migration 059, content-addressed by
--   sha256, immutable), written by the asset upload endpoint before the
--   link row. The endpoint reconciles the upload against the declaration
--   (sha256 + sizeBytes must match), so at generate time codegen only has
--   to resolve declared assets against these rows.
--
-- A re-upload for the same slot replaces the link row (ON CONFLICT
-- DO UPDATE): an upload is only accepted when its bytes match the
-- declaration, so a replacement is byte-identical in practice and never
-- changes what generate would emit. Uploads are working files, not
-- governance evidence: editing a draft leaves its rows in place (a slot
-- re-declared with the same sha256 is still fulfilled), and the down
-- migration may drop them — they are re-creatable by re-uploading.

CREATE TABLE forge_draft_assets (
  asset_id TEXT PRIMARY KEY CHECK (asset_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  draft_id TEXT NOT NULL REFERENCES forge_drafts(draft_id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK (char_length(slot) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL REFERENCES greenfield_release_asset_blobs(sha256),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/quicktime')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (draft_id, slot)
);
CREATE INDEX forge_draft_assets_draft_idx ON forge_draft_assets(draft_id);

REVOKE ALL ON forge_draft_assets FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT, UPDATE ON forge_draft_assets TO modula_api, modula_worker;
-- Backup coverage: the ledger-security suite requires every table to be
-- SELECT-readable by modula_backup (096 pattern).
GRANT SELECT ON forge_draft_assets TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
