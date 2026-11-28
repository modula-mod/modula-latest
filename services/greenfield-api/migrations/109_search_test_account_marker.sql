-- 109: test-account marker on greenfield_accounts.
--
-- Acceptance-fixture accounts (MODULE-DISTRIBUTION-03 / Phase 6S / Phase 7LB
-- runs) must stay in the database for operators but never surface in
-- Universal Search. The marker is the durable signal: the search projectors
-- tombstone their profiles and posts, and the search query excludes any
-- document whose account is marked. Marking is fail-closed by default
-- (FALSE) and only ever set deliberately.
ALTER TABLE greenfield_accounts
  ADD COLUMN is_test_account BOOLEAN NOT NULL DEFAULT FALSE;

-- The two acceptance-fixture accounts known today. This is a no-op on fresh
-- databases (the fixture accounts do not exist there) and on any database
-- where they were already marked.
UPDATE greenfield_accounts
  SET is_test_account = TRUE
  WHERE account_id IN ('account-phase6s-fixture', '01a00605-6671-7117-bf46-2dbfb3430a42');

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '109')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
