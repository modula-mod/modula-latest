-- 105_gai02_dynamic_planner
--
-- GAI-02: multi-step governed missions. After a step executes, the mission
-- returns from running to awaiting_verification for the next step instead
-- of completing. This is the only transition added; terminal states are
-- untouched. Mirrors packages/intelligence-contracts/src/state-machine.ts
-- (the in-app guard); the two must stay identical.
CREATE OR REPLACE FUNCTION intelligence_validate_mission_transition() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  IF (OLD.status = 'draft' AND NEW.status IN ('planning','cancelled')) OR
     (OLD.status = 'planning' AND NEW.status IN ('awaiting_verification','failed','cancelled','blocked')) OR
     (OLD.status = 'awaiting_verification' AND NEW.status IN ('awaiting_authorization','failed','cancelled','blocked')) OR
     (OLD.status = 'awaiting_authorization' AND NEW.status IN ('awaiting_approval','running','failed','cancelled','blocked')) OR
     (OLD.status = 'awaiting_approval' AND NEW.status IN ('running','failed','cancelled','blocked')) OR
     (OLD.status = 'running' AND NEW.status IN ('completed','failed','cancelled','blocked','awaiting_verification')) THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid intelligence mission transition: % -> %', OLD.status, NEW.status;
END;
$$ LANGUAGE plpgsql;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '105')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
