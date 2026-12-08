-- 164_p9_stage2_ar_effects (down)
--
-- Drops the Stage 2 registry columns (spec_version, capabilities) and
-- their indexes/constraints. Spec v2 rows, if any were listed, keep
-- their spec JSONB untouched — only the derived filter columns go.
-- Down sets schema_version to '162', the tip before this migration.

DROP INDEX IF EXISTS greenfield_effects_spec_version_idx;
DROP INDEX IF EXISTS greenfield_effects_capabilities_idx;

ALTER TABLE greenfield_effects
  DROP CONSTRAINT IF EXISTS greenfield_effects_capabilities_check,
  DROP CONSTRAINT IF EXISTS greenfield_effects_spec_version_check;

ALTER TABLE greenfield_effects
  DROP COLUMN IF EXISTS capabilities,
  DROP COLUMN IF EXISTS spec_version;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '162')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
