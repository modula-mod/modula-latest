-- Goals domain (DESIGN ~/workspace/modula-goals/DESIGN.md §5): personal
-- goals owned by the caller's personal actor, with progress recorded as
-- signed, server-timestamped, idempotency-keyed amount entries. Percent,
-- current amount, streaks and completion are all DERIVED from the entry
-- history in the service read path — none of them is a stored column, so
-- no stored value can drift from history (the moliboo-bonding lesson).
-- Shapes mirror migrations 087/173: owner scoping by actor, soft-delete
-- tombstones purged after 30 days, integer revision counter, partial
-- unique idempotency indexes, owner list index.
--
-- Deliberate divergence from drafts: NO abandoned-expiry. A goal
-- untouched for 180 days may be a marathon or a house deposit; inactivity
-- is not abandonment for goals (DESIGN §4).

CREATE TABLE greenfield_goals (
  goal_id TEXT PRIMARY KEY,                    -- 'goal_' || uuid, service-minted
  owner_actor_id TEXT NOT NULL REFERENCES actors(id),
  idempotency_key TEXT,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  unit TEXT NOT NULL DEFAULT 'times' CHECK (char_length(unit) BETWEEN 1 AND 24),
  target_amount NUMERIC(14,2) NOT NULL CHECK (target_amount > 0),
  deadline_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','completed','archived')),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  -- completed_at is stamped exactly once, at the active->completed flip,
  -- and a completed goal always carries it. (The design sketch's second
  -- CHECK, "completed_at IS NOT NULL OR status = 'active'", is NOT used:
  -- it would forbid archiving an active goal, which the §4 lifecycle
  -- requires — active -> archived with completed_at NULL must be legal.
  -- The service is the only writer of completed_at and sets it only in
  -- the completion transaction.)
  CHECK (status <> 'completed' OR completed_at IS NOT NULL)
);

CREATE UNIQUE INDEX greenfield_goals_idempotency_unique
  ON greenfield_goals (owner_actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX greenfield_goals_owner_list_idx
  ON greenfield_goals (owner_actor_id, updated_at DESC, goal_id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE greenfield_goal_progress_entries (
  entry_id TEXT PRIMARY KEY,                   -- 'gpe_' || uuid, service-minted
  goal_id TEXT NOT NULL REFERENCES greenfield_goals(goal_id) ON DELETE CASCADE,
  idempotency_key TEXT,
  amount_delta NUMERIC(14,2) NOT NULL CHECK (amount_delta <> 0),
  note TEXT CHECK (note IS NULL OR char_length(note) <= 280),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()   -- server clock only
);

CREATE UNIQUE INDEX greenfield_goal_progress_entries_idempotency_unique
  ON greenfield_goal_progress_entries (goal_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX greenfield_goal_progress_entries_goal_idx
  ON greenfield_goal_progress_entries (goal_id, recorded_at DESC, entry_id DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_goals TO modula_api;
-- Entries are append-only for the API, bonding-style: no UPDATE, no DELETE.
-- (The tombstone purge deletes entries only via the goal row's CASCADE,
--  under the worker's grant.)
GRANT SELECT, INSERT ON greenfield_goal_progress_entries TO modula_api;
GRANT SELECT, UPDATE, DELETE ON greenfield_goals TO modula_worker;
GRANT SELECT ON greenfield_goals, greenfield_goal_progress_entries TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '175')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
