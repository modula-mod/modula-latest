-- 122_module_review_moderation (down)
--
-- This migration is forward-only. Reverting would drop the hide state
-- (hidden_at / hidden_by_account_id / hidden_reason) from
-- greenfield_module_reviews and narrow the reports target_type CHECK back
-- to a set that excludes 'module_review', orphaning every module-review
-- report and destroying the record of which reviews were hidden, by whom
-- and why. Moderation state is production data: an automated downgrade
-- would destroy it with no way to restore it. A downgrade requires a
-- separately reviewed forward migration and an explicit maintenance
-- procedure with a complete backup of the affected rows and independent
-- validation of the result.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 122 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
