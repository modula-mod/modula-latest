-- Never discard or silently reclassify installed content. Restoring the former
-- constraint refuses rollback automatically once a React Native release exists.
ALTER TABLE greenfield_mps_ingestions DROP CONSTRAINT greenfield_studio_rn_inventory_check;
ALTER TABLE greenfield_mps_ingestions DROP CONSTRAINT greenfield_mps_ingestions_frontend_mode_check;
ALTER TABLE greenfield_mps_ingestions ADD CONSTRAINT greenfield_mps_ingestions_frontend_mode_check
  CHECK (frontend_mode IN ('none','declarative','host-contribution'));
INSERT INTO schema_metadata (key,value) VALUES ('schema_version', '192')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
