-- 127_newsroom_phase2_review: Newsroom phase 2 admin review (NEWSROOM-DESIGN.md §7 phase 2).
--
-- Module release notes are composed by the module author, not by an admin,
-- so a release-note edition must pass admin review before it can be listed
-- (scheduled or sent). The review columns mirror the Moliboo marketplace
-- creator-submit + admin-review flow (greenfield_moliboo_creator_characters:
-- status + review_note + reviewed_by + reviewed_at): a release note starts
-- "pending"; an admin approves ("approved") or rejects ("rejected", with a
-- note); editing a rejected draft resubmits it ("pending"). Editions the
-- admin composes (announcements, papers) are approved at creation -- the
-- admin is the reviewer -- so existing rows default to "approved" and the
-- send/schedule gate (review_status = "approved") is a no-op for them.
--
-- Reversible (see the .down file): the down migration drops the four
-- columns and restores schema version 126. Dropping review state loses
-- nothing the review flow cannot re-create (a pending note is reviewed
-- again; an approved note is approved again by the default).

ALTER TABLE greenfield_newsroom_editions
  ADD COLUMN review_status TEXT NOT NULL DEFAULT 'approved' CHECK (review_status IN ('pending', 'approved', 'rejected')),
  ADD COLUMN review_note TEXT,
  ADD COLUMN reviewed_by_account_id TEXT REFERENCES greenfield_accounts(account_id),
  ADD COLUMN reviewed_at TIMESTAMPTZ;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '127')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
