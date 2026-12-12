-- 183_product_page_metadata: Find 24 - the Product Hub / Gubic product page
-- as structured, updatable, REVIEWED metadata.
--
-- Until now a product page could only change by publishing a new release:
-- subtitle did not exist in code at all, there was no promotional line, no
-- poster frame for a video preview, no light/dark screenshot distinction,
-- no feature-specific Hub link, no developer response to a review, and
-- What's New always described the newest release rather than the version
-- the person actually keeps.
--
-- A revision is a whole proposed page for one product in one locale. It is
-- pending until an admin moderator approves or rejects it; only the newest
-- APPROVED revision is ever served, so a promotional line can be updated
-- without republishing a release but can never bypass review. Media are
-- references to already-ingested immutable presentation assets (migration
-- 054/059, content-addressed bytes in greenfield_release_asset_blobs) of a
-- published or superseded release of the same product - validated in the
-- service at submit time and re-checked at read time, never external URLs.
--
-- Numbering: 181 is the open Codex signing draft (#426) and 182 is Handles
-- (#441); 183 avoids both. Repository validation will report the 181/182
-- gap until those land - that is sequencing, not a collision.
-- No sequences (ledger-security sequence-coverage check).

CREATE TABLE greenfield_product_page_revisions (
  revision_id TEXT PRIMARY KEY CHECK (revision_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  product_id TEXT NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 128),
  publisher_id TEXT NOT NULL REFERENCES greenfield_publishers(publisher_id),
  locale TEXT NOT NULL CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  subtitle TEXT CHECK (subtitle IS NULL OR char_length(subtitle) BETWEEN 1 AND 30),
  promo_line TEXT CHECK (promo_line IS NULL OR char_length(promo_line) BETWEEN 1 AND 170),
  media JSONB NOT NULL DEFAULT '{"previews":[],"screenshots":[]}'::jsonb CHECK (jsonb_typeof(media) = 'object'),
  features JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(features) = 'array' AND jsonb_array_length(features) <= 12),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
  submitted_by_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  reviewed_by_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  review_reason TEXT CHECK (review_reason IS NULL OR char_length(review_reason) <= 500),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (subtitle IS NOT NULL OR promo_line IS NOT NULL
         OR jsonb_array_length(features) > 0
         OR media <> '{"previews":[],"screenshots":[]}'::jsonb),
  CHECK ((state = 'pending' AND reviewed_at IS NULL) OR (state <> 'pending' AND reviewed_at IS NOT NULL))
);
-- One open proposal per product+locale: a publisher edits by waiting for the
-- decision, so the moderation queue can never be flooded with variants.
CREATE UNIQUE INDEX greenfield_product_page_revisions_one_pending
  ON greenfield_product_page_revisions(product_id, locale) WHERE state = 'pending';
CREATE INDEX greenfield_product_page_revisions_read_idx
  ON greenfield_product_page_revisions(product_id, locale, state, reviewed_at DESC);
CREATE INDEX greenfield_product_page_revisions_queue_idx
  ON greenfield_product_page_revisions(state, created_at);

-- Developer responses to module reviews (113 + moderation 121). One response
-- per review, written only by an account with publisher access to the
-- product's publisher, hideable by an admin moderator, and never served
-- while either it or its review is hidden.
CREATE TABLE greenfield_review_developer_responses (
  response_id TEXT PRIMARY KEY CHECK (response_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  review_id TEXT NOT NULL UNIQUE REFERENCES greenfield_module_reviews(review_id) ON DELETE CASCADE,
  product_id TEXT NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 128),
  publisher_id TEXT NOT NULL REFERENCES greenfield_publishers(publisher_id),
  author_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  hidden_at TIMESTAMPTZ,
  hidden_by_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  hidden_reason TEXT CHECK (hidden_reason IS NULL OR char_length(hidden_reason) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX greenfield_review_developer_responses_product_idx
  ON greenfield_review_developer_responses(product_id, created_at DESC);

REVOKE ALL ON greenfield_product_page_revisions, greenfield_review_developer_responses FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_product_page_revisions, greenfield_review_developer_responses TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_product_page_revisions, greenfield_review_developer_responses TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '183')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
