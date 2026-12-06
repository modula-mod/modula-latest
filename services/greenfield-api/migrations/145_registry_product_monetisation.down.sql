-- 145_registry_product_monetisation (down)
--
-- Drops the registry product monetisation columns. The declared mode and
-- block are derived from the imported manifest at import time, so a
-- downgrade only loses the stored copy — re-importing re-derives it. No
-- published release depends on these columns (the manifest itself still
-- carries the declaration).

ALTER TABLE greenfield_module_releases
  DROP COLUMN IF EXISTS monetisation_json,
  DROP COLUMN IF EXISTS monetisation_mode;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '144')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
