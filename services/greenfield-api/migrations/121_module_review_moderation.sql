-- 121_module_review_moderation: admin moderation surface for module reviews.
--
-- Module ratings & reviews landed in migration 113 with no moderation
-- surface at all: any authenticated account could report nothing, no admin
-- could hide an abusive review, and hidden state did not exist. This
-- migration adds the hide state to greenfield_module_reviews and admits
-- 'module_review' as a target type of the generic moderation reports table
-- (whose target_type CHECK is widened here, following the 036/046 pattern),
-- so reviews can be reported through POST /v1/reports and triaged through
-- the existing /v1/admin/moderation/reports queue.
--
-- Hiding is a soft state, never a delete: the review row, its rating and its
-- text are preserved, and unhide restores it. Public reads
-- (list + aggregates in ModuleReviewsService) exclude hidden reviews.
-- No sequences (avoids the ledger-security sequence-coverage check).

ALTER TABLE greenfield_module_reviews
  ADD COLUMN hidden_at TIMESTAMPTZ NULL,
  ADD COLUMN hidden_by_account_id TEXT NULL REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  ADD COLUMN hidden_reason TEXT NULL CHECK (hidden_reason IS NULL OR char_length(hidden_reason) <= 500);

CREATE INDEX greenfield_module_reviews_hidden_idx
  ON greenfield_module_reviews(hidden_at)
  WHERE hidden_at IS NOT NULL;

-- Admit module reviews as a moderation-report target (036 added 'story',
-- 046 added 'comment'; this follows the same drop + re-add pattern).
ALTER TABLE reports
  DROP CONSTRAINT IF EXISTS reports_target_type_check;

ALTER TABLE reports
  ADD CONSTRAINT reports_target_type_check
  CHECK (target_type IN ('profile', 'post', 'comment', 'story', 'message', 'module_review', 'other'));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '121')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
