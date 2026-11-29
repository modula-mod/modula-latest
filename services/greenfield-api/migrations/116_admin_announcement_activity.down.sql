-- 116_admin_announcement_activity (down)
--
-- The migration is forward-only because reverting would drop the
-- admin_announcement type and the title/deep_link columns after admin
-- announcements may already have been delivered to users' Activity feeds.
-- An automated downgrade would silently destroy rows users have seen and
-- leave notification rows pointing at a type the schema no longer knows.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 116 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
