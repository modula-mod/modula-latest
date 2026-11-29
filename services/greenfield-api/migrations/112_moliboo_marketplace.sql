-- MOLIBOO-MARKETPLACE-01: the Moliboo Marketplace registry.
--
-- Master doc MOLIBOOS_complete_ecosystem.md §10 (Marketplace: adoption,
-- accessories, limited editions, creator publication; distribution models
-- open|limited|one_of_one|exclusive|creator_release|commission|seasonal|
-- licensed; rarity common|rare|epic|legendary), §4 (certificates),
-- §5 (Registry namespaces MLB-ORI/MLB-MKT/MLB-GEN/MLB-CRT/MLB-EDT/
-- MLB-CERT), §12 (monetisation price points).
--
-- Design rules, all enforced here and in src/domains/moliboo-marketplace/:
-- * NO PAYMENT CODE anywhere in this migration or the service. Priced
--   listings record a price only (price_amount_minor + price_currency);
--   the purchase step is out of scope and a priced adoption/acquire
--   returns 409 PURCHASE_NOT_AVAILABLE. There is no transactions or
--   payments table in this migration, by design.
-- * A Personal Genesis companion is NEVER adoptable and never
--   transferable. No table here references
--   greenfield_moliboo_genesis_instances: listings can target only
--   official catalogue characters, approved Creator characters, limited
--   editions, or accessories. Genesis stays out of the Marketplace
--   entirely.
-- * Creator characters live in their own table. Approval makes a Creator
--   character marketplace-eligible; it does NOT make it official — it is
--   never inserted into greenfield_moliboo_characters.
-- * Accessories REUSE greenfield_moliboo_items (migration 083 already
--   models name/slot/rarity/access/icon/palette for cosmetic items).
--   greenfield_moliboo_marketplace_accessories holds only marketplace
--   metadata (item reference, sku, price, distribution, active). Equip
--   stays on the existing PUT /v1/me/moliboos/outfit; acquiring an
--   accessory also grants the item in greenfield_moliboo_inventory
--   (source 'marketplace', added to the source CHECK below) so the
--   existing outfit authorisation works with no second equip path.
--   Adopting a character likewise grants its character item, when one
--   exists, so the adopted character can be equipped.
-- * Marketplace certificates mirror the Genesis certificate guard
--   pattern (migration 099): the hash covers IMMUTABLE fields only, the
--   Ed25519 signature is NULLABLE at issue, and the update guard permits
--   exactly one later mutation — applying the signature while unsigned.
-- * Transfers are an append-only provenance log. Adoption writes the
--   first entry (from_account_id NULL = first issue).
-- * Limited-edition copies are numbered 1..supply_total, UNIQUE per
--   edition; one copy per account per edition. The claim is serialised
--   in the service (per-edition advisory lock inside one transaction).

CREATE TABLE greenfield_moliboo_creator_characters (
  creator_character_id TEXT PRIMARY KEY CHECK (creator_character_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  registry_id TEXT NOT NULL UNIQUE CHECK (registry_id ~ '^MLB-CRT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  creator_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description TEXT CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 1000),
  personality JSONB NOT NULL CHECK (jsonb_typeof(personality) = 'object'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'published')),
  review_note TEXT CHECK (review_note IS NULL OR char_length(review_note) BETWEEN 1 AND 1000),
  reviewed_by TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status IN ('approved', 'rejected')) = (reviewed_at IS NOT NULL)),
  CHECK ((status IN ('approved', 'rejected')) = (reviewed_by IS NOT NULL))
);
CREATE INDEX greenfield_moliboo_creator_characters_creator_idx
  ON greenfield_moliboo_creator_characters(creator_account_id, created_at DESC);
CREATE INDEX greenfield_moliboo_creator_characters_status_idx
  ON greenfield_moliboo_creator_characters(status, created_at DESC);

-- A Creator character's registry identity and creator never change.
CREATE FUNCTION greenfield_moliboo_creator_character_guard() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.creator_character_id IS DISTINCT FROM NEW.creator_character_id
    OR OLD.registry_id IS DISTINCT FROM NEW.registry_id
    OR OLD.creator_account_id IS DISTINCT FROM NEW.creator_account_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'Moliboo Creator character identity is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_moliboo_creator_characters_immutable
  BEFORE UPDATE ON greenfield_moliboo_creator_characters
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_creator_character_guard();

CREATE TABLE greenfield_moliboo_marketplace_editions (
  edition_id TEXT PRIMARY KEY CHECK (edition_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  registry_id TEXT NOT NULL UNIQUE CHECK (registry_id ~ '^MLB-EDT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  character_id TEXT NOT NULL REFERENCES greenfield_moliboo_characters(character_id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  distribution_model TEXT NOT NULL CHECK (distribution_model IN ('open', 'limited', 'one_of_one', 'exclusive', 'creator_release', 'commission', 'seasonal', 'licensed')),
  rarity TEXT NOT NULL CHECK (rarity IN ('common', 'rare', 'epic', 'legendary')),
  supply_total INTEGER NOT NULL CHECK (supply_total BETWEEN 1 AND 10000),
  claimed_count INTEGER NOT NULL DEFAULT 0 CHECK (claimed_count >= 0),
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'active', 'sold_out', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (claimed_count <= supply_total),
  CHECK (status <> 'sold_out' OR claimed_count = supply_total)
);
CREATE INDEX greenfield_moliboo_marketplace_editions_character_idx
  ON greenfield_moliboo_marketplace_editions(character_id, status);

CREATE TABLE greenfield_moliboo_marketplace_edition_copies (
  copy_id TEXT PRIMARY KEY CHECK (copy_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  edition_id TEXT NOT NULL REFERENCES greenfield_moliboo_marketplace_editions(edition_id) ON DELETE CASCADE,
  edition_number INTEGER NOT NULL CHECK (edition_number BETWEEN 1 AND 10000),
  holder_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  listing_id TEXT,
  adopted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (edition_id, edition_number),
  CHECK ((holder_account_id IS NULL) = (adopted_at IS NULL))
);
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_edition_copies_holder_idx
  ON greenfield_moliboo_marketplace_edition_copies(edition_id, holder_account_id)
  WHERE holder_account_id IS NOT NULL;
CREATE INDEX greenfield_moliboo_marketplace_edition_copies_edition_idx
  ON greenfield_moliboo_marketplace_edition_copies(edition_id, edition_number);

CREATE TABLE greenfield_moliboo_marketplace_accessories (
  accessory_id TEXT PRIMARY KEY CHECK (accessory_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  item_id TEXT NOT NULL UNIQUE REFERENCES greenfield_moliboo_items(item_id) ON DELETE RESTRICT,
  sku TEXT NOT NULL UNIQUE CHECK (sku ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
  price_amount_minor INTEGER CHECK (price_amount_minor IS NULL OR price_amount_minor >= 0),
  price_currency TEXT NOT NULL DEFAULT 'GBP' CHECK (price_currency ~ '^[A-Z]{3}$'),
  distribution_model TEXT NOT NULL CHECK (distribution_model IN ('open', 'limited', 'one_of_one', 'exclusive', 'creator_release', 'commission', 'seasonal', 'licensed')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_moliboo_marketplace_accessories_active_idx
  ON greenfield_moliboo_marketplace_accessories(active, created_at DESC);

CREATE TABLE greenfield_moliboo_marketplace_listings (
  listing_id TEXT PRIMARY KEY CHECK (listing_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  listing_type TEXT NOT NULL CHECK (listing_type IN ('adoption', 'accessory', 'limited_edition', 'creator')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'sold_out', 'withdrawn')),
  character_id TEXT REFERENCES greenfield_moliboo_characters(character_id) ON DELETE RESTRICT,
  creator_character_id TEXT REFERENCES greenfield_moliboo_creator_characters(creator_character_id) ON DELETE RESTRICT,
  edition_id TEXT REFERENCES greenfield_moliboo_marketplace_editions(edition_id) ON DELETE RESTRICT,
  accessory_id TEXT REFERENCES greenfield_moliboo_marketplace_accessories(accessory_id) ON DELETE RESTRICT,
  price_amount_minor INTEGER CHECK (price_amount_minor IS NULL OR price_amount_minor >= 0),
  price_currency TEXT NOT NULL DEFAULT 'GBP' CHECK (price_currency ~ '^[A-Z]{3}$'),
  distribution_model TEXT NOT NULL CHECK (distribution_model IN ('open', 'limited', 'one_of_one', 'exclusive', 'creator_release', 'commission', 'seasonal', 'licensed')),
  rarity TEXT CHECK (rarity IS NULL OR rarity IN ('common', 'rare', 'epic', 'legendary')),
  supply_total INTEGER CHECK (supply_total IS NULL OR supply_total BETWEEN 1 AND 10000),
  supply_claimed INTEGER NOT NULL DEFAULT 0 CHECK (supply_claimed >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (CASE WHEN character_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN creator_character_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN edition_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN accessory_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  ),
  CHECK ((listing_type = 'adoption') = (character_id IS NOT NULL)),
  CHECK ((listing_type = 'creator') = (creator_character_id IS NOT NULL)),
  CHECK ((listing_type = 'limited_edition') = (edition_id IS NOT NULL)),
  CHECK ((listing_type = 'accessory') = (accessory_id IS NOT NULL)),
  CHECK (supply_claimed <= COALESCE(supply_total, supply_claimed))
);
CREATE INDEX greenfield_moliboo_marketplace_listings_public_idx
  ON greenfield_moliboo_marketplace_listings(status, listing_type, created_at DESC);
CREATE INDEX greenfield_moliboo_marketplace_listings_character_idx
  ON greenfield_moliboo_marketplace_listings(character_id) WHERE character_id IS NOT NULL;
CREATE INDEX greenfield_moliboo_marketplace_listings_edition_idx
  ON greenfield_moliboo_marketplace_listings(edition_id) WHERE edition_id IS NOT NULL;

CREATE TABLE greenfield_moliboo_marketplace_accessory_ownership (
  ownership_id TEXT PRIMARY KEY CHECK (ownership_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  accessory_id TEXT NOT NULL REFERENCES greenfield_moliboo_marketplace_accessories(accessory_id) ON DELETE RESTRICT,
  source_listing_id TEXT REFERENCES greenfield_moliboo_marketplace_listings(listing_id) ON DELETE SET NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, accessory_id)
);
CREATE INDEX greenfield_moliboo_marketplace_accessory_ownership_account_idx
  ON greenfield_moliboo_marketplace_accessory_ownership(account_id, acquired_at DESC);

CREATE TABLE greenfield_moliboo_marketplace_certificates (
  certificate_id TEXT PRIMARY KEY CHECK (certificate_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  registry_id TEXT NOT NULL UNIQUE CHECK (registry_id ~ '^MLB-CERT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  certificate_type TEXT NOT NULL CHECK (certificate_type IN ('adoption', 'authenticity', 'ownership', 'creation', 'limited_edition')),
  adoption_id TEXT,
  edition_copy_id TEXT REFERENCES greenfield_moliboo_marketplace_edition_copies(copy_id) ON DELETE RESTRICT,
  creator_character_id TEXT REFERENCES greenfield_moliboo_creator_characters(creator_character_id) ON DELETE RESTRICT,
  subject_registry_id TEXT NOT NULL CHECK (char_length(subject_registry_id) BETWEEN 1 AND 128),
  immutable_hash TEXT NOT NULL CHECK (immutable_hash ~ '^[0-9a-f]{64}$'),
  signature TEXT CHECK (signature IS NULL OR signature ~ '^[A-Za-z0-9_-]{86}$'),
  signature_key_id TEXT REFERENCES greenfield_publisher_signing_keys(key_id) ON DELETE RESTRICT,
  signature_state TEXT NOT NULL DEFAULT 'unsigned' CHECK (signature_state IN ('unsigned', 'signed')),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (CASE WHEN adoption_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN edition_copy_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN creator_character_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  ),
  CHECK ((signature_state = 'signed') = (signature IS NOT NULL)),
  CHECK ((signature_state = 'signed') = (signature_key_id IS NOT NULL))
);
CREATE INDEX greenfield_moliboo_marketplace_certificates_registry_idx
  ON greenfield_moliboo_marketplace_certificates(registry_id);
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_certificates_adoption_idx
  ON greenfield_moliboo_marketplace_certificates(adoption_id) WHERE adoption_id IS NOT NULL;
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_certificates_copy_idx
  ON greenfield_moliboo_marketplace_certificates(edition_copy_id) WHERE edition_copy_id IS NOT NULL;
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_certificates_creator_idx
  ON greenfield_moliboo_marketplace_certificates(creator_character_id)
  WHERE creator_character_id IS NOT NULL AND certificate_type = 'creation';

-- A Marketplace certificate is a permanent record. The ONLY permitted
-- update is applying the Ed25519 signature (plus its key id, state,
-- verification stamp and updated_at) while the certificate is still
-- unsigned — the same one-update-only guard as the Genesis birth
-- certificate (migration 099). Every other change fails closed.
CREATE FUNCTION greenfield_moliboo_marketplace_certificate_guard() RETURNS TRIGGER AS $$
DECLARE
  changed_columns TEXT[];
BEGIN
  IF OLD.signature_state = 'signed' THEN
    RAISE EXCEPTION 'Moliboo Marketplace certificate is signed and immutable';
  END IF;
  IF NEW.signature_state <> 'signed' THEN
    RAISE EXCEPTION 'Moliboo Marketplace certificate update must apply its signature';
  END IF;
  SELECT array_agg(column_name) INTO changed_columns
  FROM (
    SELECT 'certificate_id' AS column_name WHERE OLD.certificate_id IS DISTINCT FROM NEW.certificate_id
    UNION ALL SELECT 'registry_id' WHERE OLD.registry_id IS DISTINCT FROM NEW.registry_id
    UNION ALL SELECT 'certificate_type' WHERE OLD.certificate_type IS DISTINCT FROM NEW.certificate_type
    UNION ALL SELECT 'adoption_id' WHERE OLD.adoption_id IS DISTINCT FROM NEW.adoption_id
    UNION ALL SELECT 'edition_copy_id' WHERE OLD.edition_copy_id IS DISTINCT FROM NEW.edition_copy_id
    UNION ALL SELECT 'creator_character_id' WHERE OLD.creator_character_id IS DISTINCT FROM NEW.creator_character_id
    UNION ALL SELECT 'subject_registry_id' WHERE OLD.subject_registry_id IS DISTINCT FROM NEW.subject_registry_id
    UNION ALL SELECT 'immutable_hash' WHERE OLD.immutable_hash IS DISTINCT FROM NEW.immutable_hash
    UNION ALL SELECT 'issued_at' WHERE OLD.issued_at IS DISTINCT FROM NEW.issued_at
    UNION ALL SELECT 'created_at' WHERE OLD.created_at IS DISTINCT FROM NEW.created_at
  ) AS forbidden;
  IF changed_columns IS NOT NULL THEN
    RAISE EXCEPTION 'Moliboo Marketplace certificate fields are immutable: %', array_to_string(changed_columns, ', ');
  END IF;
  IF NEW.signature IS NULL OR NEW.signature_key_id IS NULL THEN
    RAISE EXCEPTION 'Moliboo Marketplace certificate signature application requires a signature and key id';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_moliboo_marketplace_certificates_immutable
  BEFORE UPDATE ON greenfield_moliboo_marketplace_certificates
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_marketplace_certificate_guard();

CREATE TABLE greenfield_moliboo_marketplace_adoptions (
  adoption_id TEXT PRIMARY KEY CHECK (adoption_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  character_id TEXT REFERENCES greenfield_moliboo_characters(character_id) ON DELETE RESTRICT,
  creator_character_id TEXT REFERENCES greenfield_moliboo_creator_characters(creator_character_id) ON DELETE RESTRICT,
  edition_copy_id TEXT REFERENCES greenfield_moliboo_marketplace_edition_copies(copy_id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES greenfield_moliboo_marketplace_listings(listing_id) ON DELETE RESTRICT,
  -- DEFERRABLE: the certificate references the adoption and the adoption
  -- references the certificate. Both rows are inserted in one transaction
  -- (certificate first, adoption second); the constraints are checked at
  -- COMMIT, when both rows exist. Neither side is ever nullable.
  certificate_id TEXT NOT NULL REFERENCES greenfield_moliboo_marketplace_certificates(certificate_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  adopted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (CASE WHEN character_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN creator_character_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN edition_copy_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  )
);
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_adoptions_character_idx
  ON greenfield_moliboo_marketplace_adoptions(account_id, character_id) WHERE character_id IS NOT NULL;
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_adoptions_creator_idx
  ON greenfield_moliboo_marketplace_adoptions(account_id, creator_character_id) WHERE creator_character_id IS NOT NULL;
CREATE UNIQUE INDEX greenfield_moliboo_marketplace_adoptions_copy_idx
  ON greenfield_moliboo_marketplace_adoptions(edition_copy_id) WHERE edition_copy_id IS NOT NULL;
CREATE INDEX greenfield_moliboo_marketplace_adoptions_account_idx
  ON greenfield_moliboo_marketplace_adoptions(account_id, adopted_at DESC);

-- Deferred foreign keys: edition copies reference listings, and
-- certificates reference adoptions, but both tables are created before
-- their target in dependency order (listings need editions; adoptions
-- need certificates). The constraints are added here, after all tables
-- exist, so the graph is fully enforced.
ALTER TABLE greenfield_moliboo_marketplace_edition_copies
  ADD CONSTRAINT greenfield_moliboo_marketplace_edition_copies_listing_fk
  FOREIGN KEY (listing_id) REFERENCES greenfield_moliboo_marketplace_listings(listing_id) ON DELETE SET NULL;
ALTER TABLE greenfield_moliboo_marketplace_certificates
  ADD CONSTRAINT greenfield_moliboo_marketplace_certificates_adoption_fk
  FOREIGN KEY (adoption_id) REFERENCES greenfield_moliboo_marketplace_adoptions(adoption_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE greenfield_moliboo_marketplace_transfers (
  transfer_id TEXT PRIMARY KEY CHECK (transfer_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  adoption_id TEXT,
  edition_copy_id TEXT REFERENCES greenfield_moliboo_marketplace_edition_copies(copy_id) ON DELETE RESTRICT,
  from_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  to_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  transferred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (CASE WHEN adoption_id IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN edition_copy_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  ),
  CHECK (from_account_id IS NULL OR from_account_id <> to_account_id)
);

-- Transfers reference adoptions too (nullable: limited-edition
-- transfers carry an edition copy instead). The adoption row is
-- inserted in the same transaction as the first transfer entry.
ALTER TABLE greenfield_moliboo_marketplace_transfers
  ADD CONSTRAINT greenfield_moliboo_marketplace_transfers_adoption_fk
  FOREIGN KEY (adoption_id) REFERENCES greenfield_moliboo_marketplace_adoptions(adoption_id) ON DELETE RESTRICT;
CREATE INDEX greenfield_moliboo_marketplace_transfers_adoption_idx
  ON greenfield_moliboo_marketplace_transfers(adoption_id, transferred_at) WHERE adoption_id IS NOT NULL;
CREATE INDEX greenfield_moliboo_marketplace_transfers_copy_idx
  ON greenfield_moliboo_marketplace_transfers(edition_copy_id, transferred_at) WHERE edition_copy_id IS NOT NULL;

-- Provenance is append-only: a transfer record is never rewritten.
CREATE FUNCTION greenfield_reject_moliboo_marketplace_transfer_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Moliboo Marketplace transfer records are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_moliboo_marketplace_transfers_append_only
  BEFORE UPDATE OR DELETE ON greenfield_moliboo_marketplace_transfers
  FOR EACH ROW EXECUTE FUNCTION greenfield_reject_moliboo_marketplace_transfer_mutation();

-- Marketplace grants reuse the existing wardrobe inventory so adopted
-- characters and acquired accessories can be equipped through the
-- existing PUT /v1/me/moliboos/outfit with no second equip path.
-- 'marketplace' is a grant source, never a payment record.
ALTER TABLE greenfield_moliboo_inventory
  DROP CONSTRAINT greenfield_moliboo_inventory_source_check,
  ADD CONSTRAINT greenfield_moliboo_inventory_source_check CHECK (source IN (
    'quest','achievement','collection','premium_entitlement','admin_grant','gift',
    'qa_fixture','purchase','promotion','migration','system','marketplace'
  ));

REVOKE ALL ON greenfield_moliboo_creator_characters, greenfield_moliboo_marketplace_editions,
  greenfield_moliboo_marketplace_edition_copies, greenfield_moliboo_marketplace_accessories,
  greenfield_moliboo_marketplace_listings, greenfield_moliboo_marketplace_accessory_ownership,
  greenfield_moliboo_marketplace_certificates, greenfield_moliboo_marketplace_adoptions,
  greenfield_moliboo_marketplace_transfers FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_moliboo_creator_characters, greenfield_moliboo_marketplace_editions,
  greenfield_moliboo_marketplace_edition_copies, greenfield_moliboo_marketplace_accessories,
  greenfield_moliboo_marketplace_listings, greenfield_moliboo_marketplace_accessory_ownership,
  greenfield_moliboo_marketplace_certificates, greenfield_moliboo_marketplace_adoptions,
  greenfield_moliboo_marketplace_transfers TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE ON greenfield_moliboo_creator_characters,
  greenfield_moliboo_marketplace_editions, greenfield_moliboo_marketplace_edition_copies,
  greenfield_moliboo_marketplace_accessories, greenfield_moliboo_marketplace_listings,
  greenfield_moliboo_marketplace_accessory_ownership, greenfield_moliboo_marketplace_certificates,
  greenfield_moliboo_marketplace_adoptions TO modula_api;
GRANT SELECT, INSERT ON greenfield_moliboo_marketplace_transfers TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '112')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
