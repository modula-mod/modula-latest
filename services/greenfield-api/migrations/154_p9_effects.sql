-- 154_p9_effects
--
-- P9 AR effects, Stage 1 (2D effect/filter pack + effect SDK for Forge).
-- An effect is declarative DATA, never executable code: a JSON pipeline of
-- colour adjustments (brightness, contrast, saturation, temperature, ...)
-- plus optional LUT / overlay / frame asset references (https URLs only).
-- The native camera renders the pipeline; the server stores, validates,
-- reviews and serves it. That data-only shape is why Stage 1 needs no
-- signing ceremony: nothing here executes on a device.
--
-- 1. Effect registry: `greenfield_effects` is the read model for the effect
--    browser. Rows arrive from two sources:
--      - 'modula': the first-party 2D pack seeded below (reviewed in-repo
--        as code, status 'approved' from birth).
--      - 'forge': a Forge draft's `effects` section, copied into the
--        registry when the draft is APPROVED through the Builder Programme
--        review flow (ForgeService.approve). Listing is gated on that
--        approval, not on the signed module publish, because the effect
--        spec is data served from this table; the signed publish still
--        governs the containing module. Editing an approved draft reopens
--        it and withdraws its rows (ForgeService.patchDraft).
--    `greenfield_effect_reviews` is the insert-only audit of listing
--    decisions (approval sync + admin removal), mirroring forge_reviews.
-- 2. Admits 'effect' as a module contribution type, so a Forge-generated
--    manifest can carry an `effects` contribution group and the release
--    import stores it (migration-138 / migration-139 drop + re-add
--    pattern). Without this the import fails with a CHECK violation and
--    aborts the whole registration transaction.
-- 3. `greenfield_story_items.effect_id`: the effect applied to a story
--    item, so a story round-trips its effect through the API.
-- 4. Favourites + usage: per-account favourites and an append-only use
--    log (surface + subject) with counters on the registry row.
--
-- Atlas: new tables classified in tools/decentralisation-atlas/
-- classifications.mjs (R-effects, R-effect-reviews, R-effect-favourites,
-- R-effect-uses). No sequences (avoids the ledger-security
-- sequence-coverage check); ids are UUIDs.
--
-- Reversible: the down migration drops the effect tables first, then the
-- story column, then narrows the CHECK back. Down sets schema_version to
-- '153', the tip before this migration.

ALTER TABLE greenfield_module_contributions
  DROP CONSTRAINT IF EXISTS greenfield_module_contributions_contribution_type_check;

ALTER TABLE greenfield_module_contributions
  ADD CONSTRAINT greenfield_module_contributions_contribution_type_check
  CHECK (contribution_type IN ('route','profileTab','boardSurface','setting','schema','tool','function','interModuleAction','widget','plugin','connector','job','event','feed','newsroom','browserExtension','composerPanel','effect'));

CREATE TABLE greenfield_effects (
  effect_id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('colour','light','vintage','mono','mood','portrait','seasonal','fun')),
  kind TEXT NOT NULL CHECK (kind IN ('filter','lut','overlay','frame')),
  spec JSONB NOT NULL,
  preview_asset_url TEXT,
  surfaces TEXT[] NOT NULL DEFAULT '{stories,reels,camera}',
  author_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  author_handle TEXT,
  source TEXT NOT NULL CHECK (source IN ('modula','forge')),
  source_draft_id UUID,
  source_module_id TEXT,
  source_release_id TEXT,
  package_sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('approved','withdrawn','removed')) DEFAULT 'approved',
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  use_count BIGINT NOT NULL DEFAULT 0,
  favourite_count BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  CONSTRAINT greenfield_effects_slug_format CHECK (slug ~ '^[a-z][a-z0-9-]{2,79}$'),
  CONSTRAINT greenfield_effects_forge_source CHECK (source <> 'forge' OR source_draft_id IS NOT NULL)
);
CREATE INDEX greenfield_effects_category_idx ON greenfield_effects(category, status);
CREATE INDEX greenfield_effects_status_created_idx ON greenfield_effects(status, created_at DESC);
CREATE INDEX greenfield_effects_featured_idx ON greenfield_effects(featured, status) WHERE featured;
CREATE INDEX greenfield_effects_source_draft_idx ON greenfield_effects(source_draft_id) WHERE source = 'forge';

CREATE TABLE greenfield_effect_reviews (
  review_id UUID PRIMARY KEY,
  effect_id UUID NOT NULL REFERENCES greenfield_effects(effect_id) ON DELETE CASCADE,
  package_sha256 TEXT,
  reviewer_account_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','removed')),
  reason TEXT,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_effect_reviews_effect_idx ON greenfield_effect_reviews(effect_id, decided_at DESC);

CREATE TABLE greenfield_effect_favourites (
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  effect_id UUID NOT NULL REFERENCES greenfield_effects(effect_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, effect_id)
);
CREATE INDEX greenfield_effect_favourites_effect_idx ON greenfield_effect_favourites(effect_id);

CREATE TABLE greenfield_effect_uses (
  use_id UUID PRIMARY KEY,
  effect_id UUID NOT NULL REFERENCES greenfield_effects(effect_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  surface TEXT NOT NULL CHECK (surface IN ('stories','reels','camera')),
  subject_type TEXT CHECK (subject_type IN ('story','reel')),
  subject_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_effect_uses_effect_idx ON greenfield_effect_uses(effect_id, created_at DESC);
CREATE INDEX greenfield_effect_uses_account_idx ON greenfield_effect_uses(account_id, created_at DESC);

ALTER TABLE greenfield_story_items
  ADD COLUMN effect_id UUID REFERENCES greenfield_effects(effect_id) ON DELETE SET NULL;
CREATE INDEX greenfield_story_items_effect_idx ON greenfield_story_items(effect_id) WHERE effect_id IS NOT NULL;

REVOKE ALL ON greenfield_effects FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_effects TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_effects TO modula_api;
REVOKE ALL ON greenfield_effect_reviews FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_effect_reviews TO modula_worker, modula_backup;
GRANT SELECT, INSERT ON greenfield_effect_reviews TO modula_api;
REVOKE ALL ON greenfield_effect_favourites FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_effect_favourites TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_effect_favourites TO modula_api;
REVOKE ALL ON greenfield_effect_uses FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_effect_uses TO modula_worker, modula_backup;
GRANT SELECT, INSERT ON greenfield_effect_uses TO modula_api;

-- Modula first-party 2D pack (P9 Stage 1). Pure adjustment pipelines, no
-- assets: every spec below passes validateEffectSpec (see
-- src/domains/effects/spec.ts); the effects test re-validates each seeded
-- row. Fixed UUIDs so tests and the native client can reference them.
INSERT INTO greenfield_effects
  (effect_id, slug, title, description, category, kind, spec, preview_asset_url, surfaces, author_account_id, author_handle, source, source_draft_id, source_module_id, source_release_id, package_sha256, status, featured, use_count, favourite_count, created_at, updated_at)
VALUES
  ('a2370fda-a6db-4ad2-a0bb-9c3e1c449d79', 'golden-hour', 'Golden Hour', 'Warm late-afternoon light: lifted warmth, a touch more colour, soft edges.', 'colour', 'filter', '{"version":1,"steps":[{"op":"temperature","value":0.35},{"op":"saturation","value":0.12},{"op":"vignette","value":0.15},{"op":"fade","value":0.05}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', TRUE, 0, 0, NOW(), NOW()),
  ('8a54b8d7-fe45-4a05-a0eb-2cc98ecdd200', 'noir', 'Noir', 'High-contrast black and white with film grain and a heavy vignette.', 'mono', 'filter', '{"version":1,"steps":[{"op":"saturation","value":-1},{"op":"contrast","value":0.25},{"op":"grain","value":0.2},{"op":"vignette","value":0.3}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', TRUE, 0, 0, NOW(), NOW()),
  ('2826c546-bdcb-42de-9d7c-3bc74c1b29af', 'vintage-76', 'Vintage 76', 'Faded seventies print: lifted blacks, warm cast, grain.', 'vintage', 'filter', '{"version":1,"steps":[{"op":"fade","value":0.25},{"op":"temperature","value":0.2},{"op":"vignette","value":0.25},{"op":"grain","value":0.15},{"op":"saturation","value":-0.15}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('0571358a-ebf2-4cc4-ab3e-a5d0394cad58', 'cool-dawn', 'Cool Dawn', 'Crisp blue morning light, gently lifted shadows.', 'colour', 'filter', '{"version":1,"steps":[{"op":"temperature","value":-0.3},{"op":"tint","value":0.1},{"op":"brightness","value":0.05}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('9bd1ad28-1daf-42c6-a6be-3471c9bf1d79', 'vivid-pop', 'Vivid Pop', 'Punchy colour and snap for food, outfits and street shots.', 'colour', 'filter', '{"version":1,"steps":[{"op":"saturation","value":0.35},{"op":"contrast","value":0.15},{"op":"sharpen","value":0.3}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', TRUE, 0, 0, NOW(), NOW()),
  ('46fe59a0-3574-467a-83d1-fb3a27e97ca6', 'soft-glow', 'Soft Glow', 'Gentle portrait light: slightly brighter, softly diffused.', 'portrait', 'filter', '{"version":1,"steps":[{"op":"brightness","value":0.08},{"op":"blur","value":2},{"op":"fade","value":0.1}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('fb6841c1-fb54-4d1b-a413-6ec60f1ab5ea', 'midnight', 'Midnight', 'Deep blue night mood: darker, cooler, vignetted.', 'mood', 'filter', '{"version":1,"steps":[{"op":"brightness","value":-0.15},{"op":"contrast","value":0.2},{"op":"temperature","value":-0.2},{"op":"vignette","value":0.4}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('f9c97f7a-c782-4c58-be4b-5eeec22ef5bd', 'rose-tint', 'Rose Tint', 'A soft rosy cast for portraits and golden light.', 'mood', 'filter', '{"version":1,"steps":[{"op":"tint","value":0.25},{"op":"saturation","value":0.1},{"op":"temperature","value":0.1}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('f8799f24-90cd-42c0-bd53-26fbac554f0c', 'paper', 'Paper', 'Near-mono newsprint: almost no colour, gentle grain, warm paper tone.', 'mono', 'filter', '{"version":1,"steps":[{"op":"saturation","value":-0.9},{"op":"contrast","value":0.1},{"op":"grain","value":0.25},{"op":"fade","value":0.15},{"op":"temperature","value":0.15}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('5364f8c1-9999-418f-acf3-4cf287b6cb4b', 'ember', 'Ember', 'Bonfire warmth for autumn evenings and candlelight.', 'seasonal', 'filter', '{"version":1,"steps":[{"op":"temperature","value":0.45},{"op":"saturation","value":0.2},{"op":"highlights","value":-0.1},{"op":"vignette","value":0.2}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('0512386e-8bed-418e-bcea-03215ac89c94', 'frost', 'Frost', 'Cold winter morning: icy blues, lifted brightness.', 'seasonal', 'filter', '{"version":1,"steps":[{"op":"temperature","value":-0.4},{"op":"brightness","value":0.1},{"op":"saturation","value":-0.1},{"op":"contrast","value":0.05}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW()),
  ('7617843a-3b92-4faf-987b-ab1a005abd7f', 'studio', 'Studio', 'Clean studio portrait: a little snap, a little clarity, nothing else.', 'portrait', 'filter', '{"version":1,"steps":[{"op":"contrast","value":0.1},{"op":"saturation","value":0.08},{"op":"sharpen","value":0.4},{"op":"vignette","value":0.1}]}'::jsonb, NULL, '{stories,reels,camera}', NULL, 'modula', 'modula', NULL, NULL, NULL, NULL, 'approved', FALSE, 0, 0, NOW(), NOW());

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '154')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
