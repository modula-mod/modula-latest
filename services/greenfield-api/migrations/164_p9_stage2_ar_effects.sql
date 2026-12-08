-- 164_p9_stage2_ar_effects
--
-- P9 AR effects, Stage 2 (true AR: face / world tracking). Stage 1
-- (migration 154) built the registry around spec version 1: colour
-- pipelines only. Spec version 2 is additive — a v2 spec may carry a
-- tracking section (face anchors, world anchors, person segmentation,
-- blendshape triggers) — so this migration only adds the two registry
-- columns the browser and clients filter on:
--
--   spec_version  the spec format version of the row (1 or 2). Derived
--                 from spec.version at validation time and stored so
--                 list queries never parse JSONB.
--   capabilities  the device capabilities the effect requires, derived
--                 from the tracking section by the shared validator
--                 (deriveEffectCapabilities in the manifest package):
--                 any of face / world / segmentation. Empty for every
--                 v1 effect. The browser filters with
--                 GET /v1/effects?capability=face|world|segmentation
--                 and the client still hides effects the concrete
--                 device cannot run.
--
-- Backfill: existing rows take spec_version from their stored spec
-- (every row today is version 1) and capabilities from the same
-- derivation — v1 specs have no tracking section, so the list is empty.
-- No seeded Stage 2 effect is inserted: a first-party AR effect needs a
-- real, reviewed .glb asset, and inventing one here would list an
-- effect whose model does not exist.
--
-- Face-data rule (review policy, EFFECT_REVIEW_POLICY in the manifest
-- package): landmarks, anchors and blendshapes are computed on-device
-- per frame and discarded — never stored, never sent, never logged.
-- Nothing in this schema can hold face data, by design.
--
-- Atlas: no new tables; the greenfield_effects classification
-- (R-effects) already covers the row, and its notes are updated for
-- the two new columns.
--
-- Reversible: the down migration drops the two columns and sets
-- schema_version back to '162', the tip before this migration (163 is
-- reserved for another in-flight change and is not part of this one).

ALTER TABLE greenfield_effects
  ADD COLUMN spec_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN capabilities TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE greenfield_effects
  ADD CONSTRAINT greenfield_effects_spec_version_check CHECK (spec_version IN (1, 2)),
  ADD CONSTRAINT greenfield_effects_capabilities_check CHECK (capabilities <@ ARRAY['face', 'world', 'segmentation']::text[]);

UPDATE greenfield_effects
SET spec_version = COALESCE((spec ->> 'version')::integer, 1),
    capabilities = '{}';

CREATE INDEX greenfield_effects_capabilities_idx ON greenfield_effects USING GIN (capabilities);
CREATE INDEX greenfield_effects_spec_version_idx ON greenfield_effects(spec_version, status);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '164')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
