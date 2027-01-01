-- 212_double_opt_in_introductions (Matei's ideas 2026-12-12, Modula 14;
-- PROVISIONAL number: 186 is the tip on main at branch time and other
-- open branches also carry migrations, so this renumbers at merge time
-- if another migration lands first).
--
-- A double opt-in introduction is a consent record, not a contact
-- channel. One person who already has a mutual follow with both parties
-- may ask each of them, separately, whether they are willing to be
-- introduced. Nothing is created between the parties -- no follow, no
-- conversation, no message, no notification payload beyond the request
-- itself -- until both accept, and even then the only result is that
-- the introduction reads "connected" and the two people can use the
-- ordinary follow/message flows, with all of those flows' own gates.
--
-- Declining is private by construction: a decline closes the row and
-- the API never presents the individual decisions to the introducer or
-- to the other party, so "closed" does not say who said no (or whether
-- anyone did -- the introducer cancelling is its own state, visible
-- because the introducer did it). Rows expire; expiry is applied lazily
-- by the service on every read/write it touches, so no worker is needed
-- for correctness.
--
-- The pair is stored ordered (party_a < party_b) so the partial unique
-- index can stop the same introducer opening the same pair twice, in
-- either order. A closed pair is also cooled down in the service, so a
-- decline cannot be re-asked next week by the same introducer.

CREATE TABLE introductions (
  id TEXT PRIMARY KEY,
  introducer_actor_id TEXT NOT NULL REFERENCES actors(id),
  party_a_actor_id TEXT NOT NULL REFERENCES actors(id),
  party_b_actor_id TEXT NOT NULL REFERENCES actors(id),
  note TEXT CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 280),
  state TEXT NOT NULL CHECK (state IN ('pending','connected','closed','expired','cancelled')),
  party_a_decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (party_a_decision IN ('pending','accepted','declined')),
  party_b_decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (party_b_decision IN ('pending','accepted','declined')),
  expires_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (party_a_actor_id < party_b_actor_id),
  CHECK (introducer_actor_id <> party_a_actor_id AND introducer_actor_id <> party_b_actor_id),
  -- Connected means both accepted; nothing else may claim it.
  CHECK (state <> 'connected' OR (party_a_decision = 'accepted' AND party_b_decision = 'accepted')),
  CHECK ((state = 'pending') = (resolved_at IS NULL))
);

CREATE UNIQUE INDEX introductions_one_open_per_pair_idx
  ON introductions (introducer_actor_id, party_a_actor_id, party_b_actor_id)
  WHERE state = 'pending';

CREATE INDEX introductions_introducer_idx ON introductions (introducer_actor_id, created_at DESC);
CREATE INDEX introductions_party_a_idx ON introductions (party_a_actor_id, created_at DESC);
CREATE INDEX introductions_party_b_idx ON introductions (party_b_actor_id, created_at DESC);

REVOKE ALL ON introductions FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT, INSERT ON introductions TO modula_api;
GRANT UPDATE (state, party_a_decision, party_b_decision, resolved_at, updated_at) ON introductions TO modula_api;
GRANT SELECT ON introductions TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '212')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
