-- modula:migrate no-transaction
-- 160_outbox_unpublished_index: partial index for the worker outbox drain.
--
-- The worker drain (services/greenfield-worker/src/outbox/drain.ts) runs
-- every pass over `WHERE published_at IS NULL ORDER BY created_at` — until
-- now outbox_events had no index beyond its primary key (migration 001), so
-- every pass sequentially scanned and sorted the whole table, which grows
-- monotonically because published rows are retained. This partial index
-- covers exactly the drain predicate: only unpublished rows are indexed.
-- No retention/purge change here — that is a separate decision.
--
-- Built CONCURRENTLY so writes to the existing outbox_events table are not
-- blocked during the build, following the 098 pattern. The runner executes
-- each statement on its own in autocommit mode (see
-- NO_TRANSACTION_DIRECTIVE in src/database/migrate.ts).
--
-- Retry safety: if a previous attempt failed part-way, its ledger row is
-- absent and an INVALID index may be left behind; the first statement
-- removes it so a re-run rebuilds the index cleanly.
DROP INDEX CONCURRENTLY IF EXISTS outbox_events_unpublished_idx;
CREATE INDEX CONCURRENTLY outbox_events_unpublished_idx
  ON outbox_events (created_at)
  WHERE published_at IS NULL;
INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '160')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
