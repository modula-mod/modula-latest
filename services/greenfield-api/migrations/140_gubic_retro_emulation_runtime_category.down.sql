-- 140_gubic_retro_emulation_runtime_category (down)
--
-- Restores the migration 078 `runtime_category` CHECK (no
-- 'retro-emulation'). Fails if a catalogue entry already uses the
-- retro-emulation category — delete or re-categorise such entries first;
-- refusing to silently orphan them is the point.

ALTER TABLE greenfield_game_catalogue_entries
  DROP CONSTRAINT greenfield_game_catalogue_entries_runtime_category_check;

ALTER TABLE greenfield_game_catalogue_entries
  ADD CONSTRAINT greenfield_game_catalogue_entries_runtime_category_check
  CHECK (runtime_category IN (
    'html5-javascript', 'phaser', 'playcanvas', 'browser-runtime', 'streamed'
  ));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '139')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
