DO $$ BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 147 is prohibited: signing grants and governance history are forward-only';
END $$;
