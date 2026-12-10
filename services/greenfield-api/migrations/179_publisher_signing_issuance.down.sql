DO $$ BEGIN
  RAISE EXCEPTION 'unsafe automated downgrade of 179 is prohibited: signing grants and governance history are forward-only';
END $$;
