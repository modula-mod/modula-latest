-- 142_forge_universal_codegen (down)
--
-- Drops the universal-codegen mirrors. Drafts created under v6 keep
-- their draft_json, which v5 code rejects as unknown fields — downgrade
-- is not supported for v6 drafts; this down migration exists only so
-- the migration chain stays reversible for the schema, not for the data.

ALTER TABLE greenfield_module_releases
  DROP CONSTRAINT IF EXISTS greenfield_module_releases_product_kind_check;
ALTER TABLE greenfield_module_releases
  ADD CONSTRAINT greenfield_module_releases_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme'));
ALTER TABLE greenfield_extension_targets
  DROP CONSTRAINT IF EXISTS greenfield_extension_targets_product_kind_check;
ALTER TABLE greenfield_extension_targets
  ADD CONSTRAINT greenfield_extension_targets_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme'));
ALTER TABLE greenfield_extension_runtime_projection
  DROP CONSTRAINT IF EXISTS greenfield_extension_runtime_projection_product_kind_check;
ALTER TABLE greenfield_extension_runtime_projection
  ADD CONSTRAINT greenfield_extension_runtime_projection_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme'));
ALTER TABLE greenfield_developer_products
  DROP CONSTRAINT IF EXISTS greenfield_developer_products_kind_check;
ALTER TABLE greenfield_developer_products
  ADD CONSTRAINT greenfield_developer_products_kind_check
  CHECK (kind IN (
    'module','addon','plugin','function','tool','widget','connector',
    'backend-service','backend-engine','game-module',
    'service','engine','game','integration','theme'
  ));
DROP INDEX IF EXISTS forge_drafts_family_idx;
ALTER TABLE forge_drafts
  DROP COLUMN IF EXISTS family_display_name,
  DROP COLUMN IF EXISTS family_id,
  DROP COLUMN IF EXISTS contribution_type;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
