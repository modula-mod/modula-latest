-- 187 down: drop the I1 inventory tables and restore the 083/084 item
-- catalogue shape. Scroll definitions are removed with the tables that
-- referenced them; wardrobe and character items are untouched.

DROP TABLE IF EXISTS greenfield_moliboo_inventory_ledger;
DROP TABLE IF EXISTS greenfield_moliboo_inventory_entitlements;
DROP TABLE IF EXISTS greenfield_moliboo_name_history;
DROP TABLE IF EXISTS greenfield_moliboo_naming_state;
DROP TABLE IF EXISTS greenfield_moliboo_inventory_grants;
DROP TABLE IF EXISTS greenfield_moliboo_inventory_instances;
DROP TABLE IF EXISTS greenfield_moliboo_inventory_stacks;
DROP FUNCTION IF EXISTS greenfield_moliboo_inventory_append_only();

DELETE FROM greenfield_moliboo_items WHERE item_type = 'scroll';

ALTER TABLE greenfield_moliboo_items
  DROP CONSTRAINT greenfield_moliboo_items_scroll_shape_check,
  DROP CONSTRAINT greenfield_moliboo_items_scroll_effect_check,
  DROP CONSTRAINT greenfield_moliboo_items_slot_check,
  DROP CONSTRAINT greenfield_moliboo_items_item_type_check,
  DROP COLUMN effect_kind,
  DROP COLUMN stackable,
  DROP COLUMN bound_default,
  DROP COLUMN description,
  DROP COLUMN definition_version,
  ADD CONSTRAINT greenfield_moliboo_items_slot_check
    CHECK (slot IN ('character','headwear','hair','face','top','outerwear','bottom','footwear','back','handheld','aura')),
  ADD CONSTRAINT greenfield_moliboo_items_item_type_check
    CHECK (item_type IN ('character','cosmetic'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '186')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
