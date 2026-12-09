-- 171_forge_universal_codegen
--
-- Forge universal codegen (Universal Generator programme, design §5.1):
-- drafts gain a contribution type, a template, and a family. Additive
-- only: no column is renamed, dropped, or retyped.
--
-- * contribution_type — the draft's contribution kind. Defaults to
--   'module': every draft written before this migration is a module.
-- * family_id / family_display_name — queryable mirrors of the
--   draft_json family block (the same mirror rule as template_pin):
--   the family is derived (owner + family_id); there is no
--   forge_families table in v1.
-- * The existing UNIQUE (owner_account_id, module_id, version) is kept
--   unchanged: contribution ids share one namespace across types (a
--   panel and a module cannot share an id). The existing
--   status-transition trigger is unchanged: the state machine is
--   identical for every type.
-- * draft_json keeps carrying the full draft (contributionType /
--   template / family / bindings / links live there); the columns are
--   queryable mirrors.
--
-- Down migration: drop the index + columns. Drafts created under v6
-- keep their draft_json, which v5 code would reject as unknown fields —
-- downgrade is not supported for v6 drafts; the down migration exists
-- only so the migration chain stays reversible for the schema, not for
-- the data.

ALTER TABLE forge_drafts
  ADD COLUMN contribution_type TEXT NOT NULL DEFAULT 'module'
    CHECK (contribution_type IN ('module', 'panel', 'game', 'plugin', 'extension', 'tool')),
  ADD COLUMN family_id TEXT NULL
    CHECK (family_id IS NULL OR family_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  ADD COLUMN family_display_name TEXT NULL
    CHECK (family_display_name IS NULL OR char_length(family_display_name) BETWEEN 1 AND 80);
CREATE INDEX forge_drafts_family_idx ON forge_drafts (owner_account_id, family_id);

-- R1 (kind-aware release import): the registry's product_kind CHECKs
-- predate standalone panels and browser extensions as first-class
-- kinds. Widen them the same way 054 widened them for engine/game/
-- integration/theme (drop + re-add, allowed set only grows).
ALTER TABLE greenfield_module_releases
  DROP CONSTRAINT IF EXISTS greenfield_module_releases_product_kind_check;
ALTER TABLE greenfield_module_releases
  ADD CONSTRAINT greenfield_module_releases_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme','panel','extension'));
ALTER TABLE greenfield_extension_targets
  DROP CONSTRAINT IF EXISTS greenfield_extension_targets_product_kind_check;
ALTER TABLE greenfield_extension_targets
  ADD CONSTRAINT greenfield_extension_targets_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme','panel','extension'));
ALTER TABLE greenfield_extension_runtime_projection
  DROP CONSTRAINT IF EXISTS greenfield_extension_runtime_projection_product_kind_check;
ALTER TABLE greenfield_extension_runtime_projection
  ADD CONSTRAINT greenfield_extension_runtime_projection_product_kind_check
  CHECK (product_kind IN ('module','addon','plugin','function','tool','widget','connector','service','engine','game','integration','theme','panel','extension'));
ALTER TABLE greenfield_developer_products
  DROP CONSTRAINT IF EXISTS greenfield_developer_products_kind_check;
ALTER TABLE greenfield_developer_products
  ADD CONSTRAINT greenfield_developer_products_kind_check
  CHECK (kind IN (
    'module','addon','plugin','function','tool','widget','connector',
    'backend-service','backend-engine','game-module',
    'service','engine','game','integration','theme','panel','extension'
  ));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '142')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
