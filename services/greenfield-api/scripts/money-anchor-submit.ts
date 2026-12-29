/**
 * Money x DIMON anchor submitter (LINKAGE-DESIGN.md).
 *
 * Drains greenfield_money_anchors rows in status 'pending' through
 * the DIMON anchor transport named by MODULA_DIMON_ANCHOR_CMD (the
 * sibling Cordon x DIMON track's dimon-anchor.sh) and stores the
 * cordon-anchor-bundle v1 receipt fields on each confirmed row.
 *
 * Usage: pnpm --filter @modula/greenfield-api money:anchor-submit [-- --limit 50]
 * Env:   MODULA_DIMON_ANCHOR_CMD (required — refuses to run without it)
 *        MODULA_MONEY_ANCHOR_STAGING_DIR (bundle staging root,
 *        default: <tmpdir>/modula-money-anchors)
 *
 * Fail-closed: with no transport configured this prints a clear
 * refusal and exits non-zero; pending rows are left untouched.
 */
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadConfig} from '../src/config/index.js'
import {createDb} from '../src/database/client.js'
import {createMoneyAnchorSubmitter} from '../src/domains/monetisation/anchors.js'

const config = loadConfig()
const limitArg = process.argv.indexOf('--limit')
const limit = limitArg >= 0 ? Number(process.argv[limitArg + 1]) : 50
if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
  console.error('money-anchor-submit: --limit must be an integer 1-500')
  process.exit(2)
}

const stagingRoot = process.env.MODULA_MONEY_ANCHOR_STAGING_DIR ?? join(tmpdir(), 'modula-money-anchors')
const db = createDb(config.databaseUrl)
try {
  const submitter = createMoneyAnchorSubmitter(db, config.monetisation, stagingRoot)
  if (!submitter) {
    console.error(
      'money-anchor-submit: MODULA_DIMON_ANCHOR_CMD is not configured, so no DIMON anchor transport is available. ' +
        'Pending anchor rows are left untouched (fail-closed). Set MODULA_DIMON_ANCHOR_CMD to the dimon-anchor.sh command template and re-run.',
    )
    process.exit(2)
  }
  const result = await submitter.drain(limit)
  console.log(JSON.stringify({stagingRoot, ...result}))
} finally {
  await db.destroy()
}
