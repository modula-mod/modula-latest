-- 141_forge_draft_assets (down)
--
-- Drops the Forge draft-asset link table. Uploads are working files, not
-- governance evidence: no published release depends on these rows (the
-- published package carries the fulfilled manifest references, and the
-- media blobs themselves stay in greenfield_release_asset_blobs), so a
-- downgrade only loses the draft->upload links, which re-uploading
-- recreates. Fails if a draft-asset row is somehow referenced elsewhere —
-- refusing to silently orphan it is the point.

DROP TABLE IF EXISTS forge_draft_assets;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '140')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
