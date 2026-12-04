-- 136_composer_panel_contributions (down)
--
-- Restores the migration-135 CHECK (without 'composerPanel') and schema
-- version 135. Any per-account contribution states stored while 136 was
-- applied are dropped first with the table, so the narrowed CHECK can be
-- re-added.

DROP TABLE IF EXISTS greenfield_module_contribution_states;

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '135')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
