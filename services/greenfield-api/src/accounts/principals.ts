import {isPrincipalId, mintPrincipalId} from '@modula/greenfield-identity'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'

/**
 * GreenField M1 principals: the portable identity column (migration 191).
 *
 * Format frozen by Andrei 2026-12-14 (D02 DESIGN Q6/Q4):
 * gf-principal:<uuidv7>, minted in application code by
 * @modula/greenfield-identity, never in SQL and never derived from the
 * node-local account_id. Registration dual-writes it; this module owns the
 * idempotent backfill for accounts that predate the column and the
 * validation counts an operator checks before and after.
 *
 * Internal only in this slice: no API DTO, export or log line carries a
 * principal. Nothing can resolve one yet -- production node keys do not
 * exist, so no delegation can be signed and a principal must not be
 * presented as a usable portable identity until M2 and the node-identity
 * ceremony make it one. Exposing it early would only create a permanent
 * cross-surface correlator with no user benefit.
 */

export type PrincipalValidation = {
  accounts: number
  withPrincipal: number
  missing: number
  distinctPrincipals: number
  tombstoned: number
  invalidFormat: number
  deletedWithoutTombstone: number
}

export type PrincipalBackfillSummary = {
  apply: boolean
  batchSize: number
  batches: number
  assigned: number
  /** Rows still NULL when a dry run looked; 0 after a complete apply. */
  wouldAssign: number
  before: PrincipalValidation
  after: PrincipalValidation
}

const PRINCIPAL_PATTERN =
  '^gf-principal:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'

export async function validatePrincipals(db: ModulaDb): Promise<PrincipalValidation> {
  const result = await sql<{
    accounts: number
    with_principal: number
    missing: number
    distinct_principals: number
    tombstoned: number
    invalid_format: number
    deleted_without_tombstone: number
  }>`
    SELECT
      count(*)::int AS accounts,
      count(principal_id)::int AS with_principal,
      count(*) FILTER (WHERE principal_id IS NULL)::int AS missing,
      count(DISTINCT principal_id)::int AS distinct_principals,
      count(principal_tombstoned_at)::int AS tombstoned,
      count(*) FILTER (WHERE principal_id IS NOT NULL AND principal_id !~ ${PRINCIPAL_PATTERN})::int AS invalid_format,
      count(*) FILTER (WHERE status = 'deleted' AND principal_id IS NOT NULL AND principal_tombstoned_at IS NULL)::int AS deleted_without_tombstone
    FROM greenfield_accounts
  `.execute(db)
  const row = result.rows[0]!
  return {
    accounts: row.accounts,
    withPrincipal: row.with_principal,
    missing: row.missing,
    distinctPrincipals: row.distinct_principals,
    tombstoned: row.tombstoned,
    invalidFormat: row.invalid_format,
    deletedWithoutTombstone: row.deleted_without_tombstone,
  }
}

function isPrincipalUniqueViolation(error: unknown): boolean {
  const candidate = error as {code?: string; constraint?: string} | null
  return candidate?.code === '23505'
    && candidate.constraint === 'greenfield_accounts_principal_id_unique'
}

/**
 * Assign a fresh principal to every account that has none, in locked
 * batches. Idempotent and concurrency-safe:
 *
 * - each batch claims rows with FOR UPDATE SKIP LOCKED, so concurrent
 *   runners partition the work instead of double-assigning;
 * - every UPDATE is still guarded by principal_id IS NULL;
 * - a minted value that already exists (or repeats inside the batch) is
 *   discarded and re-minted, never reused; a unique violation from a
 *   writer outside the lock retries the whole batch with fresh mints;
 * - deleted legacy rows are assigned too and the migration trigger
 *   tombstones them in the same write, so a later NOT NULL slice is not
 *   blocked by history and no tombstoned principal can be recycled;
 * - an assigned principal is never touched again (the database trigger
 *   refuses it), so a rerun is a no-op.
 *
 * Dry run by default at the script boundary; here apply must be explicit.
 */
export async function backfillPrincipals(
  db: ModulaDb,
  options: {
    apply: boolean
    batchSize?: number
    /** Test seam for collision handling; production always mints fresh. */
    mint?: () => string
  },
): Promise<PrincipalBackfillSummary> {
  const batchSize = options.batchSize ?? 500
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new Error('batchSize must be an integer between 1 and 10000')
  }
  const mint = options.mint ?? (() => mintPrincipalId())
  const before = await validatePrincipals(db)
  if (!options.apply) {
    return {apply: false, batchSize, batches: 0, assigned: 0, wouldAssign: before.missing, before, after: before}
  }

  let batches = 0
  let assigned = 0
  let lockedWaits = 0
  for (;;) {
    let claimed = 0
    let updated = 0
    for (let attempt = 1; ; attempt += 1) {
      try {
        const outcome = await db.transaction().execute(async trx => {
          const rows = await sql<{account_id: string}>`
            SELECT account_id FROM greenfield_accounts
            WHERE principal_id IS NULL
            ORDER BY account_id
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED
          `.execute(trx)
          const used = new Set<string>()
          let count = 0
          for (const row of rows.rows) {
            let principalId: string | null = null
            for (let mintAttempt = 0; mintAttempt < 16 && principalId === null; mintAttempt += 1) {
              const candidate = mint()
              if (!isPrincipalId(candidate)) throw new Error('minted principal does not match the frozen gf-principal:<uuidv7> format')
              if (used.has(candidate)) continue
              const existing = await trx
                .selectFrom('greenfield_accounts')
                .select('account_id')
                .where('principal_id', '=', candidate)
                .executeTakeFirst()
              if (!existing) principalId = candidate
            }
            if (principalId === null) throw new Error('could not mint an unused principal after 16 attempts')
            used.add(principalId)
            const result = await trx
              .updateTable('greenfield_accounts')
              .set({principal_id: principalId})
              .where('account_id', '=', row.account_id)
              .where('principal_id', 'is', null)
              .executeTakeFirst()
            count += Number(result.numUpdatedRows)
          }
          return {claimed: rows.rows.length, updated: count}
        })
        claimed = outcome.claimed
        updated = outcome.updated
        break
      } catch (error) {
        // A concurrent registration outside our row locks minted the same
        // value first. The batch rolled back whole; retry with fresh mints.
        if (!isPrincipalUniqueViolation(error) || attempt >= 5) throw error
      }
    }
    if (claimed === 0) {
      // Nothing claimable can still mean a concurrent runner holds the
      // remaining rows. Only finish when nothing is missing, so the
      // summary never reports completion over somebody else's lock.
      if ((await validatePrincipals(db)).missing === 0) break
      lockedWaits += 1
      if (lockedWaits > 400) throw new Error('principal backfill: rows stayed locked by another writer')
      await new Promise(resolve => setTimeout(resolve, 25))
      continue
    }
    lockedWaits = 0
    batches += 1
    assigned += updated
  }

  const after = await validatePrincipals(db)
  return {apply: true, batchSize, batches, assigned, wouldAssign: after.missing, before, after}
}
