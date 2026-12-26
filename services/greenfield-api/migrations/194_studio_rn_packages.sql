-- The installed .tgz is already immutable, content-addressed and installation-scoped.
-- Keep the three bundle descriptions in the signed MPS rather than granting
-- another write path to the legacy single-JSON frontend table.
ALTER TABLE greenfield_mps_ingestions DROP CONSTRAINT greenfield_mps_ingestions_frontend_mode_check;
ALTER TABLE greenfield_mps_ingestions ADD CONSTRAINT greenfield_mps_ingestions_frontend_mode_check
  CHECK (frontend_mode IN ('none','declarative','host-contribution','react-native'));
ALTER TABLE greenfield_mps_ingestions ADD CONSTRAINT greenfield_studio_rn_inventory_check CHECK (
  frontend_mode <> 'react-native' OR (
    release_id IS NOT NULL AND
    (manifest #>> '{frontend,mode}') IS NOT DISTINCT FROM 'react-native' AND
    jsonb_typeof(manifest #> '{frontend,reactNative,bundles}') IS NOT DISTINCT FROM 'object' AND
    (manifest #> '{frontend,reactNative,bundles}') ?& ARRAY['ios','android','web']
  )
);
INSERT INTO schema_metadata (key,value) VALUES ('schema_version', '194')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
