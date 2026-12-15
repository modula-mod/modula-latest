-- 188_post_disclosures (find 417, PROVISIONAL number: main ends at 187, guard forbids gaps
-- and several unmerged 188s exist; renumber at merge time if needed).
-- Expand-only. Two separate author declarations -- made with AI, paid
-- partnership -- on the post and on the two payloads that become a post
-- (draft, scheduled), so a declaration made in the composer survives
-- saving, scheduling and the worker publish. Default false is the
-- honest backfill: nobody declared anything on an existing post, and no
-- declaration is invented for them. Self-declared only; not verification,
-- not a trust badge, no reach or entitlement attached.
-- Find 414 article embeds need no schema: the block stores only a post
-- id inside the existing article body JSON and is resolved per viewer.

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS disclosure_ai_made BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS disclosure_paid_partnership BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE greenfield_post_drafts
  ADD COLUMN IF NOT EXISTS disclosure_ai_made BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS disclosure_paid_partnership BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE greenfield_scheduled_posts
  ADD COLUMN IF NOT EXISTS disclosure_ai_made BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS disclosure_paid_partnership BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '188')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
