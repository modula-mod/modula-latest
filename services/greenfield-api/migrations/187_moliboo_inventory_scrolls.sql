-- 187_moliboo_inventory_scrolls (I1): the real,
-- account-keyed Moliboo inventory for consumables and instances, and the
-- first scroll (Name Change).
--
-- This EXTENDS the migration-083 catalogue (greenfield_moliboo_items keeps
-- the one definition row per item, with its rarity language) instead of
-- inventing a parallel catalogue. 083/084 ownership
-- (greenfield_moliboo_inventory) is ownership-only -- PRIMARY KEY
-- (account_id, item_id), no quantity -- so stacks, instances, grants, the
-- consumption ledger and entitlements are new tables here. The 083/084
-- wardrobe rows stay the wardrobe authority until I2 migrates them
-- explicitly; the I1 inventory read surfaces them as a labelled legacy
-- section rather than silently becoming a fourth truth. The opaque
-- client-trusted mascot-progress blob (161) and marketplace accessory
-- ownership (112) are untouched and never read as inventory authority.
--
-- Fences enforced in schema, not just in prose:
-- * Scroll effects are a CLOSED server-side enum. I1 has exactly one
--   effect, name_change. There is no effect that touches bond, care,
--   mood, verification, intelligence, memory, permissions, DNA or the
--   certificate, and clients never declare effects.
-- * No payments and no currency: grant sources exclude purchase, and no
--   table here holds a balance, a price or a coin.
-- * No stats, no buffs, no friendship XP, no RNG, no destructive
--   enhancement. Instances carry an enhancement level column for the
--   deterministic I4 ladder; nothing in I1 changes it.
-- * Quantities can never go negative; grants are idempotent per
--   (account, source, idempotency_key); the consumption ledger is
--   append-only (undo is a new entry, never an update) and idempotent
--   per (account, idempotency_key).
-- * Everything account-keyed cascades on account deletion. The
--   append-only guards therefore reject updates always, and deletes only
--   while the account still exists -- a cascade (account already gone in
--   the same transaction) is the one legitimate delete.
-- * Names are never unique. No unique index on any name column, here or
--   in Genesis: a thousand Moliboos may share a name, like cats.

ALTER TABLE greenfield_moliboo_items
  DROP CONSTRAINT greenfield_moliboo_items_slot_check,
  DROP CONSTRAINT greenfield_moliboo_items_item_type_check,
  ADD COLUMN effect_kind TEXT CHECK (effect_kind IN ('name_change')),
  ADD COLUMN stackable BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN bound_default BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN description TEXT CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 300),
  ADD COLUMN definition_version INTEGER NOT NULL DEFAULT 1 CHECK (definition_version >= 1),
  ADD CONSTRAINT greenfield_moliboo_items_slot_check
    CHECK (slot IN ('character','headwear','hair','face','top','outerwear','bottom','footwear','back','handheld','aura','none')),
  ADD CONSTRAINT greenfield_moliboo_items_item_type_check
    CHECK (item_type IN ('character','cosmetic','scroll')),
  -- A scroll is exactly an item with a closed-enum effect; wardrobe and
  -- characters can never carry one. Scrolls are not worn.
  ADD CONSTRAINT greenfield_moliboo_items_scroll_effect_check
    CHECK ((item_type = 'scroll') = (effect_kind IS NOT NULL)),
  ADD CONSTRAINT greenfield_moliboo_items_scroll_shape_check
    CHECK (item_type <> 'scroll' OR (slot = 'none' AND wearable = FALSE AND character_id IS NULL));

-- The one I1 scroll. Earned only, bound, never bought, never traded
-- (Andrei 2026-12-12, decisions 4/16/17/39): first naming free forever,
-- one free correction, then one scroll at the first milestone (the first
-- completed achievement quest, real server evidence) and one at each
-- Genesis anniversary (real born_at). There is no seasonal quest kind in
-- the quest substrate (daily/weekly/achievement/collection), so the
-- seasonal-quest scroll is parked honestly, not faked. Safety rename is
-- always free. No RNG anywhere in this path. See
-- docs/moliboo/INVENTORY-I1.md.
INSERT INTO greenfield_moliboo_items (
  item_id, name, slot, rarity, access, family, set_id, icon_key, palette,
  sort_order, active, item_type, character_id, wearable, effect_kind,
  stackable, bound_default, description, definition_version
) VALUES (
  'moliboo.item.name_change_scroll', 'Name Change Scroll', 'none', 'rare',
  'earnable', NULL, NULL, 'scroll.name_change', '[]'::jsonb, 9000, TRUE,
  'scroll', NULL, FALSE, 'name_change', TRUE, TRUE,
  'Rename your Moliboo once. DNA, certificate, bond and memory do not change.', 1
);

CREATE TABLE greenfield_moliboo_inventory_stacks (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  bound BOOLEAN NOT NULL DEFAULT TRUE,
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, item_id, bound)
);

-- Instances where individuality is real (provenance, later deterministic
-- enhancement). I1 seeds no instance item: the Name Change Scroll stacks.
-- The grant service creates instances for any non-stackable scroll
-- definition, so I2+ unlock scrolls do not need a new holdings model.
CREATE TABLE greenfield_moliboo_inventory_instances (
  inventory_instance_id TEXT PRIMARY KEY CHECK (inventory_instance_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  bound BOOLEAN NOT NULL DEFAULT TRUE,
  enhancement_level INTEGER NOT NULL DEFAULT 0 CHECK (enhancement_level BETWEEN 0 AND 5),
  provenance JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provenance) = 'object'),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_moliboo_inventory_instances_account_idx
  ON greenfield_moliboo_inventory_instances(account_id, acquired_at DESC, inventory_instance_id);

-- Every grant, with its source and an idempotency key per source event:
-- an achievement, milestone or admin action can never grant twice.
-- 'purchase' is deliberately absent -- I1 has no payments.
CREATE TABLE greenfield_moliboo_inventory_grants (
  grant_id TEXT PRIMARY KEY CHECK (grant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  bound BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL CHECK (source IN ('achievement','quest','milestone','seasonal','admin_grant','system','qa_fixture')),
  source_ref TEXT NOT NULL CHECK (char_length(source_ref) BETWEEN 1 AND 300),
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 160),
  inventory_instance_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(inventory_instance_ids) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, source, idempotency_key)
);
CREATE INDEX greenfield_moliboo_inventory_grants_account_idx
  ON greenfield_moliboo_inventory_grants(account_id, created_at DESC, grant_id);

-- Private name history: a keepsake, never public, never in certificate
-- verification. Deliberately NOT append-only in schema: a safety rename
-- purges the earlier name values, because nobody should be trapped with
-- a harmful name even in their own private history.
CREATE TABLE greenfield_moliboo_name_history (
  history_id TEXT PRIMARY KEY CHECK (history_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES greenfield_moliboo_genesis_instances(instance_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('first_naming','free_correction','scroll','safety','undo')),
  previous_name TEXT CHECK (previous_name IS NULL OR char_length(previous_name) BETWEEN 1 AND 80),
  new_name TEXT NOT NULL CHECK (char_length(new_name) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_moliboo_name_history_account_idx
  ON greenfield_moliboo_name_history(account_id, created_at, history_id);

-- Allowance state. First naming is derived from the companion itself
-- (name IS NULL = never named, stays free until used, never an item).
-- Only the free-correction count needs state; the allowance size is
-- server configuration, not schema.
CREATE TABLE greenfield_moliboo_naming_state (
  account_id TEXT PRIMARY KEY REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  free_corrections_used INTEGER NOT NULL DEFAULT 0 CHECK (free_corrections_used >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only consumption ledger. One row per use, written in the same
-- transaction as the effect; undo appends its own row pointing at the
-- original. Names are never copied here (history_id only, SET NULL when
-- a safety rename purges history), so the ledger can stay append-only
-- without retaining a harmful name. request_hash binds an idempotency
-- key to the exact request: replaying the same key with a different
-- name is a conflict, not a second spend.
CREATE TABLE greenfield_moliboo_inventory_ledger (
  ledger_id TEXT PRIMARY KEY CHECK (ledger_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('consumption','undo')),
  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('name_change')),
  quantity_delta INTEGER NOT NULL CHECK (quantity_delta IN (-1, 0)),
  bound BOOLEAN NOT NULL DEFAULT TRUE,
  inventory_instance_id TEXT REFERENCES greenfield_moliboo_inventory_instances(inventory_instance_id) ON DELETE CASCADE,
  history_id TEXT REFERENCES greenfield_moliboo_name_history(history_id) ON DELETE SET NULL,
  undoes_ledger_id TEXT REFERENCES greenfield_moliboo_inventory_ledger(ledger_id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 160),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  undo_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, idempotency_key),
  CHECK ((entry_type = 'undo') = (undoes_ledger_id IS NOT NULL)),
  CHECK (entry_type <> 'consumption' OR quantity_delta = -1),
  CHECK (entry_type <> 'undo' OR quantity_delta = 0)
);
CREATE INDEX greenfield_moliboo_inventory_ledger_account_idx
  ON greenfield_moliboo_inventory_ledger(account_id, created_at DESC, ledger_id);
-- One undo per consumption, enforced even under concurrency.
CREATE UNIQUE INDEX greenfield_moliboo_inventory_ledger_undo_once_idx
  ON greenfield_moliboo_inventory_ledger(undoes_ledger_id) WHERE undoes_ledger_id IS NOT NULL;

-- Unlock entitlements (scenes, expression sets, outfit slots in I2/I3).
-- I1's only effect is an act, not an unlock, so nothing writes here yet;
-- the table, the inventory read and the export are real so unlock scrolls
-- land on existing machinery. Versioned like features.
CREATE TABLE greenfield_moliboo_inventory_entitlements (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL CHECK (entitlement_key ~ '^[a-z0-9][a-z0-9._-]{2,159}$'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  source_item_id TEXT REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (account_id, entitlement_key)
);

CREATE FUNCTION greenfield_moliboo_inventory_append_only() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The one legitimate update is the ledger history_id SET NULL fired by
    -- a safety-rename history purge (an FK referential action, which runs
    -- as a plain update). Everything else fails closed.
    IF TG_TABLE_NAME = 'greenfield_moliboo_inventory_ledger'
      AND OLD.history_id IS NOT NULL AND NEW.history_id IS NULL
      AND OLD.ledger_id = NEW.ledger_id AND OLD.account_id = NEW.account_id
      AND OLD.item_id = NEW.item_id AND OLD.entry_type = NEW.entry_type
      AND OLD.effect_kind = NEW.effect_kind AND OLD.quantity_delta = NEW.quantity_delta
      AND OLD.bound = NEW.bound
      AND OLD.inventory_instance_id IS NOT DISTINCT FROM NEW.inventory_instance_id
      AND OLD.undoes_ledger_id IS NOT DISTINCT FROM NEW.undoes_ledger_id
      AND OLD.idempotency_key = NEW.idempotency_key AND OLD.request_hash = NEW.request_hash
      AND OLD.undo_until IS NOT DISTINCT FROM NEW.undo_until
      AND OLD.created_at = NEW.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Moliboo inventory grants and ledger are append-only';
  END IF;
  IF EXISTS (SELECT 1 FROM greenfield_accounts WHERE account_id = OLD.account_id) THEN
    RAISE EXCEPTION 'Moliboo inventory grants and ledger are append-only';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_moliboo_inventory_grants_append_only
  BEFORE UPDATE OR DELETE ON greenfield_moliboo_inventory_grants
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_inventory_append_only();
CREATE TRIGGER greenfield_moliboo_inventory_ledger_append_only
  BEFORE UPDATE OR DELETE ON greenfield_moliboo_inventory_ledger
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_inventory_append_only();

GRANT SELECT, INSERT, UPDATE ON greenfield_moliboo_inventory_stacks,
  greenfield_moliboo_inventory_instances, greenfield_moliboo_naming_state,
  greenfield_moliboo_inventory_entitlements TO modula_api;
GRANT SELECT, INSERT, DELETE ON greenfield_moliboo_name_history TO modula_api;
GRANT SELECT, INSERT ON greenfield_moliboo_inventory_grants,
  greenfield_moliboo_inventory_ledger TO modula_api;
GRANT SELECT ON greenfield_moliboo_inventory_stacks,
  greenfield_moliboo_inventory_instances, greenfield_moliboo_inventory_grants,
  greenfield_moliboo_name_history, greenfield_moliboo_naming_state,
  greenfield_moliboo_inventory_ledger,
  greenfield_moliboo_inventory_entitlements TO modula_worker, modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
