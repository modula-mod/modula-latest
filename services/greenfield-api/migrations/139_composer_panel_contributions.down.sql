-- 139_composer_panel_contributions (down)
--
-- Restores the pre-composerPanel CHECK (without 'composerPanel') and
-- schema version 138. Any per-account contribution states stored while
-- 139 was applied are dropped first with the table, and any
-- 'composerPanel' contributions stored while 139 was applied are deleted
-- first (following the 070/123/130 down pattern) so the narrowed CHECK
-- can be re-added. The contributions are derived from the module
-- manifest; re-import recreates them.
-- NOTE: 137 (post polls) and 138 (browser extensions) have landed;
-- the schema_version below is 138, and the CHECK restored here keeps
-- 'browserExtension' (the 138 state) - only 'composerPanel' is removed.

DROP TABLE IF EXISTS greenfield_module_contribution_states;

DELETE FROM greenfield_module_contributions WHERE contribution_type = 'composerPanel';

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom','browserExtension'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '138')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
