-- 145_registry_product_monetisation
--
-- Monetisation declaration storage (Monetisation Programme §2.1, Phase M1).
--
-- The registry stores the declared monetisation mode with the product
-- record (greenfield_module_releases), plus the declared block as JSON,
-- so listings serve the declaration and clients never trust the package's
-- self-report. The release import (importPendingReview) writes both
-- columns from the imported manifest; the listing reads the stored
-- columns with the stored manifest as fallback.
--
-- Number: 145 is the next free number at branch time. Main is at 141;
-- P2 holds 142, P4 143, P5 144, P8 146, P9 147, P11 149, P12 150, P13 151,
-- P17 153, P19 154, P20 155 (all verified live on their branches). 145 was
-- P7's old number, freed when P7 renumbered 145 -> 141. The in-branch gap
-- 142-144 is the known accepted gap-check failure for in-flight branches:
-- the merge-order renumber pass resolves it at merge time.
--
-- Backfill: every existing product was imported before any monetisation
-- field existed, so every existing row is 'free' with no declared JSON —
-- the DEFAULTs below are the correct backfill, no UPDATE needed.

ALTER TABLE greenfield_module_releases
  ADD COLUMN monetisation_mode TEXT NOT NULL DEFAULT 'free'
    CHECK (monetisation_mode IN ('free', 'ads', 'premium', 'ads+premium')),
  ADD COLUMN monetisation_json JSONB
    CHECK (monetisation_json IS NULL OR jsonb_typeof(monetisation_json) = 'object');

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '145')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
