DO $$ BEGIN RAISE EXCEPTION 'Founder approval policy is forward-only; use a reviewed forward migration' USING ERRCODE = '0A000'; END $$;
