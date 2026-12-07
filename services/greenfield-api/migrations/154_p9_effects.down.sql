-- 154_p9_effects (down)
--
-- Drops the P9 effect registry tables, the story item effect column, and
-- narrows the contribution_type CHECK back to the pre-effect list.
-- Down sets schema_version to '153' (the prefix-1 convention: 153 is the
-- migration this reverses to).

ALTER TABLE greenfield_story_items DROP COLUMN IF EXISTS effect_id;

DROP TABLE IF EXISTS greenfield_effect_uses;
DROP TABLE IF EXISTS greenfield_effect_favourites;
DROP TABLE IF EXISTS greenfield_effect_reviews;
DROP TABLE IF EXISTS greenfield_effects;

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom','browserExtension','composerPanel'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '153')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
