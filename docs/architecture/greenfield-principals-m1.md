# GreenField M1 principals

Andrei froze the format and the existing-account answer on 2026-12-14
(D02 DESIGN Q6/Q4): `gf-principal:<uuidv7>`, and a safe backfill for
accounts that predate it.

## What exists

- Migration 191 (provisional slot, see below) adds nullable unique
  `greenfield_accounts.principal_id` with the frozen-format check, plus
  `principal_tombstoned_at`. Expand-only: the migration mints nothing.
- Database immutability: an assigned principal can never change or be
  cleared, a tombstone can never move or clear, and a deleted row with a
  principal is tombstoned in the same write, whichever path deleted it.
  Account rows are retained on deletion, so the unique constraint makes a
  tombstoned principal unrecyclable.
- Minting is in application code only (`mintPrincipalId` in
  `@modula/greenfield-identity`), never SQL, never derived from
  `account_id`.
- Dual-write at every runtime account-creation path found by audit: the
  single registration insert (`AccountService.register`, which Apple
  linking and the atlas identity CLI also funnel through or attach to),
  the preview and communities-QA seeds, the distribution benchmark and
  the disposable capacity tool. Direct test-fixture inserts stay NULL on
  purpose: they are disposable rows, and the backfill is proven against
  exactly that legacy shape.
- `scripts/backfill-principals.ts`: dry-run by default, `--apply` explicit,
  batched `FOR UPDATE SKIP LOCKED`, `principal_id IS NULL` guarded,
  colliding mints discarded, deleted history assigned and tombstoned,
  validation counts printed (never principal values), rerun a no-op.

## What deliberately does not exist

- **No API exposure.** No DTO, export or log line carries a principal.
  Nothing can resolve one yet, so exposing it would only create a
  permanent correlator with no user benefit.
- **No delegation, no node identity.** Production node keys do not exist;
  nothing here signs or asserts authority. That is M2 plus the operator
  node-identity ceremony.
- **No NOT NULL.** A later slice, only once a production backfill is
  proven complete and every writer is known to dual-write.
- **No production backfill in this PR.** `--apply` against production is
  its own explicit operator go, after merge and deploy.

## Migration slot

Main ends at `190_taught_routines` on ec617a7f. This branch proposes
`191_greenfield_principals` immediately after it. The Channels pin PR
also proposes 191. Reconcile the order before either branch lands.
Recheck the migration directory, exact ledger, rollback sequence and
workflow tip whenever the base changes. The rollback rehearsal uses a
disposable database with no assigned principals.
The down migration locks the accounts table and refuses rollback if
any principal has been assigned or tombstoned.
