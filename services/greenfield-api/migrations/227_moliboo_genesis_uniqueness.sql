-- UNIQUE-DNA Slice A: a Genesis seed and an exact full DNA can never be
-- issued twice -- guaranteed by the database, not by probability.
--
-- PROVISIONAL NUMBER: main tip was 186 and six open drafts also carried
-- 187 when this was written (2026-12-13). Renumber at merge time against
-- then-current main (this may become 193+) and re-check the open-PR list.
--
-- Andrei's rule: no user must ever, absolutely never, have the same
-- Moliboo as another. Slice A is the half that can ship on DNA v1:
--   * fingerprints are computed BY THE DATABASE from the traits on every
--     insert (an app-supplied fingerprint is overwritten), with exact
--     per-version shape validation that fails closed;
--   * a hash-only claim registry (no account id, no instance id, no
--     traits, no raw seed) claims the seed and the exact full DNA in a
--     fixed global order inside the birth transaction. The primary key
--     is the guarantee: two concurrent births with the same candidate
--     cannot both commit the same claim, on any number of API instances;
--   * claims have no foreign key and no cascade, so deleting an account
--     never frees its Moliboo for reissue (tombstones; "ever" means ever);
--   * DNA is immutable (trigger + UPDATE revoked);
--   * legacy beings are backfilled with derived fingerprint metadata and
--     DISTINCT claims only: traits, seeds, versions, timestamps, names
--     and certificates are unchanged, and the migration succeeds whether
--     or not legacy duplicates exist. Only aggregate counts are logged.
--
-- HONEST LIMIT: appearance is fingerprinted here but deliberately NOT
-- claimed while births are DNA v1 -- 400 nominal looks (240 rendered)
-- means an appearance claim would stop births, not protect anyone.
-- Visible uniqueness needs the DNA v2 trait space plus renderer
-- (Slice B), which will claim appearance (and reject new v1 inserts).
-- Do not claim "never the same look" on the strength of this migration.
--
-- A hash collision cannot break the promise: identical traits always
-- hash identically, so duplicates are always caught; a collision
-- between different traits only causes an unnecessary reseed.

-- No birth may slip between the legacy backfill and the triggers. The
-- runner holds its advisory lock and one transaction; this lock also
-- blocks concurrent API inserts for the duration.
LOCK TABLE greenfield_moliboo_genesis_dna IN ACCESS EXCLUSIVE MODE;

-- Canonical trait dictionary, validated exactly per DNA version.
-- Stable snake_case keys; trait IDs as stored; hex lowercased; scores as
-- integers; aptitudes sorted (order is a derivation artefact). Absent
-- optional traits are omitted and 'none' normalises to absent, so a v1
-- fingerprint never changes when later versions add slots. Identity is
-- traits only: no seed, ids, name, born-at, wearables, dna_version or
-- lineage labels. Anything malformed or any unknown version raises.
CREATE FUNCTION greenfield_moliboo_genesis_canonical_traits(
  p_dna_version INTEGER, p_appearance JSONB, p_temperament JSONB,
  p_personality JSONB, p_aptitudes JSONB
) RETURNS JSONB AS $$
DECLARE
  palette JSONB;
  score_key TEXT;
  score_value NUMERIC;
  scores JSONB := '{}'::jsonb;
  aptitude_list TEXT[];
BEGIN
  IF p_dna_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA version % is not recognised', p_dna_version
      USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_appearance) <> 'object' OR jsonb_typeof(p_temperament) <> 'object'
     OR jsonb_typeof(p_personality) <> 'object' OR jsonb_typeof(p_aptitudes) <> 'array' THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA shape is malformed' USING ERRCODE = '22023';
  END IF;
  IF (SELECT COALESCE(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(p_appearance) k)
       <> ARRAY['body','eyes','palette','silhouette']
     OR (SELECT COALESCE(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(p_temperament) k)
       <> ARRAY['curiosity','energy','sociability']
     OR (SELECT COALESCE(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(p_personality) k)
       <> ARRAY['communication','humour','patience'] THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 keys are not exact' USING ERRCODE = '22023';
  END IF;
  palette := p_appearance -> 'palette';
  IF jsonb_typeof(palette) <> 'object'
     OR (SELECT COALESCE(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(palette) k)
       <> ARRAY['accent','name','primary','secondary'] THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 palette keys are not exact' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_appearance -> 'body') <> 'string'
     OR jsonb_typeof(p_appearance -> 'silhouette') <> 'string'
     OR jsonb_typeof(p_appearance -> 'eyes') <> 'string'
     OR jsonb_typeof(palette -> 'name') <> 'string'
     OR jsonb_typeof(palette -> 'primary') <> 'string'
     OR jsonb_typeof(palette -> 'secondary') <> 'string'
     OR jsonb_typeof(palette -> 'accent') <> 'string'
     OR jsonb_typeof(p_personality -> 'humour') <> 'string'
     OR jsonb_typeof(p_personality -> 'patience') <> 'string'
     OR jsonb_typeof(p_personality -> 'communication') <> 'string' THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 trait types are malformed' USING ERRCODE = '22023';
  END IF;
  IF p_appearance ->> 'body' NOT IN ('puff','sprite','orb','wisp','cub')
     OR p_appearance ->> 'silhouette' NOT IN ('round','tall','wide','small')
     OR p_appearance ->> 'eyes' NOT IN ('round','sparkle','sleepy','bright')
     OR palette ->> 'name' NOT IN ('dawn','tide','grove','dusk','ember')
     OR p_personality ->> 'humour' NOT IN ('playful','dry','gentle','witty')
     OR p_personality ->> 'patience' NOT IN ('low','medium','high')
     OR p_personality ->> 'communication' NOT IN ('concise','warm','detailed','playful')
     OR palette ->> 'primary' !~ '^#[0-9a-fA-F]{6}$'
     OR palette ->> 'secondary' !~ '^#[0-9a-fA-F]{6}$'
     OR palette ->> 'accent' !~ '^#[0-9a-fA-F]{6}$' THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 trait values are not in the vocabulary' USING ERRCODE = '22023';
  END IF;
  FOREACH score_key IN ARRAY ARRAY['curiosity','energy','sociability'] LOOP
    IF jsonb_typeof(p_temperament -> score_key) <> 'number' THEN
      RAISE EXCEPTION 'Moliboo Genesis DNA v1 score % is malformed', score_key USING ERRCODE = '22023';
    END IF;
    score_value := (p_temperament ->> score_key)::numeric;
    IF score_value <> trunc(score_value) OR score_value < 0 OR score_value > 100 THEN
      RAISE EXCEPTION 'Moliboo Genesis DNA v1 score % is out of range', score_key USING ERRCODE = '22023';
    END IF;
    scores := scores || jsonb_build_object(score_key, trunc(score_value)::integer::text);
  END LOOP;
  IF jsonb_array_length(p_aptitudes) <> 2
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_aptitudes) e WHERE jsonb_typeof(e) <> 'string') THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 aptitudes are malformed' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(v ORDER BY v) INTO aptitude_list FROM jsonb_array_elements_text(p_aptitudes) v;
  IF aptitude_list[1] = aptitude_list[2]
     OR NOT (aptitude_list <@ ARRAY['finance','cryptocurrency','forex','chemistry',
       'software-engineering','business','creative-arts','productivity','education',
       'research','marketing','communication','personal-organisation','entertainment']) THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA v1 aptitudes are not two distinct vocabulary values' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'body', p_appearance ->> 'body',
    'silhouette', p_appearance ->> 'silhouette',
    'eyes', p_appearance ->> 'eyes',
    'palette_name', palette ->> 'name',
    'palette_primary', lower(palette ->> 'primary'),
    'palette_secondary', lower(palette ->> 'secondary'),
    'palette_accent', lower(palette ->> 'accent'),
    'humour', p_personality ->> 'humour',
    'patience', p_personality ->> 'patience',
    'communication', p_personality ->> 'communication',
    'aptitudes', array_to_string(aptitude_list, ',')
  ) || scores;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Domain-separated, length-prefixed, key-sorted encoding, SHA-256 hex.
-- Not JSON: the identical bytes are produced in TypeScript
-- (src/domains/moliboo-genesis/fingerprint.ts) without depending on
-- either side's JSON escaping or JSONB key order. ASCII only.
CREATE FUNCTION greenfield_moliboo_genesis_fingerprint(p_kind TEXT, p_traits JSONB)
RETURNS TEXT AS $$
DECLARE
  encoded TEXT;
BEGIN
  IF p_kind NOT IN ('dna','appearance') THEN
    RAISE EXCEPTION 'Moliboo Genesis fingerprint kind % is not recognised', p_kind USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(string_agg(
           length(key)::text || ':' || key || '=' || length(value)::text || ':' || value || ';',
           '' ORDER BY key), '')
    INTO encoded
    FROM jsonb_each_text(p_traits)
   WHERE value <> 'none'
     AND (p_kind = 'dna' OR key = ANY (ARRAY['body','silhouette','eyes','palette_name',
            'palette_primary','palette_secondary','palette_accent']));
  RETURN encode(sha256(convert_to('modula.moliboo.genesis/1:' || p_kind || ';' || encoded, 'UTF8')), 'hex');
END;
$$ LANGUAGE plpgsql IMMUTABLE;

CREATE FUNCTION greenfield_moliboo_genesis_seed_fingerprint(p_seed TEXT)
RETURNS TEXT AS $$
BEGIN
  IF p_seed !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Moliboo Genesis seed is malformed' USING ERRCODE = '22023';
  END IF;
  RETURN encode(sha256(convert_to(
    'modula.moliboo.genesis/1:seed;' || length(p_seed)::text || ':' || p_seed || ';', 'UTF8')), 'hex');
END;
$$ LANGUAGE plpgsql IMMUTABLE;

ALTER TABLE greenfield_moliboo_genesis_dna
  ADD COLUMN dna_fingerprint TEXT CHECK (dna_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD COLUMN appearance_fingerprint TEXT CHECK (appearance_fingerprint ~ '^[0-9a-f]{64}$');

-- The actual guarantee. Hashes only -- no account id, instance id,
-- traits or raw seed -- which is also what makes retaining the tombstone
-- after account deletion defensible (flagged for privacy/retention
-- review). Slice A claims seed + exact DNA only; Slice B widens the
-- kind check when DNA v2 makes appearance claims survivable.
CREATE TABLE greenfield_moliboo_genesis_trait_claims (
  claim_kind TEXT NOT NULL CHECK (claim_kind IN ('seed','dna')),
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  source TEXT NOT NULL CHECK (source IN ('legacy','birth')),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (claim_kind, fingerprint)
);
REVOKE ALL ON greenfield_moliboo_genesis_trait_claims FROM PUBLIC, modula_api, modula_worker;
-- Only the birth trigger can acquire a claim for a new instance.
GRANT SELECT ON greenfield_moliboo_genesis_trait_claims TO modula_backup;

-- Legacy backfill: derived metadata only. A malformed legacy row makes
-- the canonicaliser raise and aborts the whole migration for a reviewed
-- decision -- a skipped being would be an unclaimed being.
UPDATE greenfield_moliboo_genesis_dna d
   SET dna_fingerprint = greenfield_moliboo_genesis_fingerprint('dna', t.traits),
       appearance_fingerprint = greenfield_moliboo_genesis_fingerprint('appearance', t.traits)
  FROM (SELECT instance_id,
               greenfield_moliboo_genesis_canonical_traits(
                 dna_version, appearance, temperament, personality, aptitudes) AS traits
          FROM greenfield_moliboo_genesis_dna) t
 WHERE t.instance_id = d.instance_id;

-- DISTINCT claims: legacy duplicates collapse into one claim, every
-- existing being stays exactly as born, and no future birth can add
-- another copy of anything already issued.
INSERT INTO greenfield_moliboo_genesis_trait_claims (claim_kind, fingerprint, source)
SELECT DISTINCT 'seed', greenfield_moliboo_genesis_seed_fingerprint(dna_seed), 'legacy'
  FROM greenfield_moliboo_genesis_dna;
INSERT INTO greenfield_moliboo_genesis_trait_claims (claim_kind, fingerprint, source)
SELECT DISTINCT 'dna', dna_fingerprint, 'legacy'
  FROM greenfield_moliboo_genesis_dna;

-- Aggregate counts only: no ids, no traits, no handles.
DO $$
DECLARE
  total BIGINT; seed_groups BIGINT; seed_excess BIGINT;
  dna_groups BIGINT; dna_excess BIGINT; look_groups BIGINT; look_excess BIGINT;
BEGIN
  SELECT count(*) INTO total FROM greenfield_moliboo_genesis_dna;
  SELECT count(*), COALESCE(sum(c - 1), 0) INTO seed_groups, seed_excess
    FROM (SELECT count(*) c FROM greenfield_moliboo_genesis_dna GROUP BY dna_seed HAVING count(*) > 1) s;
  SELECT count(*), COALESCE(sum(c - 1), 0) INTO dna_groups, dna_excess
    FROM (SELECT count(*) c FROM greenfield_moliboo_genesis_dna GROUP BY dna_fingerprint HAVING count(*) > 1) s;
  SELECT count(*), COALESCE(sum(c - 1), 0) INTO look_groups, look_excess
    FROM (SELECT count(*) c FROM greenfield_moliboo_genesis_dna GROUP BY appearance_fingerprint HAVING count(*) > 1) s;
  RAISE NOTICE 'moliboo genesis uniqueness legacy aggregates: rows=%, seed_duplicate_groups=%, seed_excess_rows=%, dna_duplicate_groups=%, dna_excess_rows=%, appearance_duplicate_groups=%, appearance_excess_rows=%, malformed_rows=0',
    total, seed_groups, seed_excess, dna_groups, dna_excess, look_groups, look_excess;
END;
$$;

ALTER TABLE greenfield_moliboo_genesis_dna
  ALTER COLUMN dna_fingerprint SET NOT NULL,
  ALTER COLUMN appearance_fingerprint SET NOT NULL;
CREATE INDEX greenfield_moliboo_genesis_dna_fingerprint_idx
  ON greenfield_moliboo_genesis_dna(dna_fingerprint);
CREATE INDEX greenfield_moliboo_genesis_dna_appearance_fingerprint_idx
  ON greenfield_moliboo_genesis_dna(appearance_fingerprint);

-- Every insert, app or direct SQL: the database computes the
-- fingerprints (overwriting anything supplied), then claims seed, then
-- exact DNA -- a fixed global order, which is also the deadlock
-- argument. A claim conflict raises a dedicated recognisable error so
-- the service can tell "reseed" from every other failure. Claims live
-- in the birth transaction: a conflict rolls back instance, DNA,
-- certificate and any earlier claim together.
CREATE FUNCTION public.greenfield_moliboo_genesis_dna_claim() RETURNS TRIGGER SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  traits JSONB;
  inserted INTEGER;
BEGIN
  traits := public.greenfield_moliboo_genesis_canonical_traits(
    NEW.dna_version, NEW.appearance, NEW.temperament, NEW.personality, NEW.aptitudes);
  NEW.dna_fingerprint := public.greenfield_moliboo_genesis_fingerprint('dna', traits);
  NEW.appearance_fingerprint := public.greenfield_moliboo_genesis_fingerprint('appearance', traits);

  INSERT INTO public.greenfield_moliboo_genesis_trait_claims (claim_kind, fingerprint, source)
  VALUES ('seed', public.greenfield_moliboo_genesis_seed_fingerprint(NEW.dna_seed), 'birth')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted = 0 THEN
    RAISE EXCEPTION 'Moliboo Genesis seed already claimed'
      USING ERRCODE = '23505', CONSTRAINT = 'moliboo_genesis_seed_claim';
  END IF;

  INSERT INTO public.greenfield_moliboo_genesis_trait_claims (claim_kind, fingerprint, source)
  VALUES ('dna', NEW.dna_fingerprint, 'birth')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted = 0 THEN
    RAISE EXCEPTION 'Moliboo Genesis DNA already claimed'
      USING ERRCODE = '23505', CONSTRAINT = 'moliboo_genesis_dna_claim';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
REVOKE ALL ON FUNCTION public.greenfield_moliboo_genesis_dna_claim() FROM PUBLIC, modula_api, modula_worker;
CREATE TRIGGER greenfield_moliboo_genesis_dna_claim_on_insert
  BEFORE INSERT ON greenfield_moliboo_genesis_dna
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_genesis_dna_claim();

-- DNA never changes after birth. Art updates re-render the same trait
-- ids better; they never rewrite them. Nothing in the app updates DNA.
CREATE FUNCTION greenfield_moliboo_genesis_dna_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Moliboo Genesis DNA is immutable' USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER greenfield_moliboo_genesis_dna_immutable
  BEFORE UPDATE ON greenfield_moliboo_genesis_dna
  FOR EACH ROW EXECUTE FUNCTION greenfield_moliboo_genesis_dna_guard();
REVOKE UPDATE ON greenfield_moliboo_genesis_dna FROM modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '227')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
