-- 117: user-chosen call IDs (4-10 digits) with a 30-day release cooldown.
--
-- Migration 101 minted random 8-digit codes only, and revoked codes stayed
-- reserved forever (the primary key). The app lets the user choose a 4-10
-- digit ID, so the column CHECK widens to 4-10 digits (first digit 1-9,
-- matching the mint rule). A revoked or replaced code now becomes claimable
-- again only after a 30-day cooldown: revoked_at records when the code
-- stopped being live, released_at records when it may be claimed again.
-- Rows whose cooldown already expired keep no reservation; a fresh claim of
-- such a code deletes the stale row and inserts a new one (see claimCallId).
ALTER TABLE greenfield_call_ids DROP CONSTRAINT greenfield_call_ids_code_check;
ALTER TABLE greenfield_call_ids ADD CONSTRAINT greenfield_call_ids_code_check CHECK (code ~ '^[1-9][0-9]{3,9}$');
ALTER TABLE greenfield_call_ids ADD COLUMN released_at TIMESTAMPTZ;
-- Codes already revoked keep a 30-day cooldown measured from their revoke time.
UPDATE greenfield_call_ids SET released_at = revoked_at + INTERVAL '30 days' WHERE revoked_at IS NOT NULL;

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '117')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
