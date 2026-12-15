/**
 * Assign GreenField principals (migration 188) to accounts that predate
 * the column. Dry-run is the default and writes nothing; --apply is a
 * production write when pointed at production and needs its own explicit
 * go. Idempotent: only NULL principal_id rows are assigned, an assigned
 * principal is never changed, deleted rows are tombstoned by the database
 * trigger, and the summary prints validation counts only -- never a
 * principal value.
 *
 * Usage:
 *   MODULA_DATABASE_URL=... tsx scripts/backfill-principals.ts [--apply]
 *     [--batch-size N]
 */
import {backfillPrincipals} from '../src/accounts/principals.js'
import {createDb} from '../src/database/client.js'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const batchIndex = args.indexOf('--batch-size')
const batchSize = batchIndex >= 0 ? Number(args[batchIndex + 1]) : undefined
if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000)) {
  throw new Error('--batch-size must be an integer between 1 and 10000')
}
const unknown = args.filter((arg, index) =>
  arg !== '--apply' && arg !== '--batch-size' && (batchIndex < 0 || index !== batchIndex + 1))
if (unknown.length) throw new Error('unknown arguments, expected [--apply] [--batch-size N]')

const databaseUrl = process.env.MODULA_DATABASE_MIGRATOR_URL ?? process.env.MODULA_DATABASE_URL
if (!databaseUrl) throw new Error('MODULA_DATABASE_MIGRATOR_URL or MODULA_DATABASE_URL is required')

const db = createDb(databaseUrl)
try {
  const summary = await backfillPrincipals(db, {apply, batchSize})
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  if (apply && (summary.after.missing !== 0
    || summary.after.distinctPrincipals !== summary.after.withPrincipal
    || summary.after.invalidFormat !== 0
    || summary.after.deletedWithoutTombstone !== 0)) {
    throw new Error('principal backfill validation failed; see the counts above')
  }
} finally {
  await db.destroy()
}
