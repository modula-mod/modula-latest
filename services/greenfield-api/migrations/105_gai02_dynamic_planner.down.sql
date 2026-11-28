-- 105_gai02_dynamic_planner (down)
--
-- The migration is forward-only because reverting the transition guard
-- while a multi-step mission is mid-flight would strand it: a mission that
-- has already returned from running to awaiting_verification for its next
-- step would fail at the next step boundary with an invalid-transition
-- error under the old guard. An automated downgrade must not break a
-- mission the Governor has already authorized step by step.
DO $$
BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 105 is prohibited; use an explicitly reviewed fail-closed procedure'
    USING ERRCODE = '42501';
END;
$$;
