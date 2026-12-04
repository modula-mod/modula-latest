-- 139_composer_panel_contributions (down)
--
-- Restores the pre-composerPanel CHECK (without 'composerPanel') and
-- schema version 136. Any per-account contribution states stored while
-- 139 was applied are dropped first with the table, and any
-- 'composerPanel' contributions stored while 139 was applied are deleted
-- first (following the 070/123/130 down pattern) so the narrowed CHECK
-- can be re-added. The contributions are derived from the module
-- manifest; re-import recreates them.
-- NOTE: 136 is the tip on main right now (137/138 not yet merged); at
-- the final rebase, once #338 (137) and #336 (138) land, flip the
-- schema_version below to 138.

DROP TABLE IF EXISTS greenfield_module_contribution_states;

DELETE FROM greenfield_module_contributions WHERE contribution_type = 'composerPanel';

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '136')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
