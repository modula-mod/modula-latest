-- 140_gubic_retro_emulation_runtime_category: admit the retro-emulation
-- catalogue runtime category.
--
-- The shared GUBIC engine definition
-- (packages/greenfield-module-registry-contracts/src/gubic.ts) now lists
-- 'retro-emulation' as an accepted engine with catalogue category
-- 'retro-emulation' (graphics 'none'). Migration 078 created the
-- `runtime_category` CHECK without it; this migration extends the CHECK so a
-- retro-emulation catalogue entry can be stored. The constraint was created
-- inline in 078, so Postgres named it
-- `greenfield_game_catalogue_entries_runtime_category_check`.
--
-- The engines test (tests/gubic.engines.test.ts) reads 078 and this file
-- and requires the final list to equal GUBIC_RUNTIME_CATEGORIES.

ALTER TABLE greenfield_game_catalogue_entries
  DROP CONSTRAINT greenfield_game_catalogue_entries_runtime_category_check;

ALTER TABLE greenfield_game_catalogue_entries
  ADD CONSTRAINT greenfield_game_catalogue_entries_runtime_category_check
  CHECK (runtime_category IN (
    'html5-javascript', 'phaser', 'playcanvas', 'retro-emulation',
    'browser-runtime', 'streamed'
  ));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '140')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
