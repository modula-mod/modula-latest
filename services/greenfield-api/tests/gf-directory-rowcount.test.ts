import {describe, expect, it} from 'vitest'

import type {ModulaDb} from '../src/database/client.js'
import {createKyselyDirectoryExecutor} from '../src/directory/store.js'

/**
 * Kysely's Postgres driver reports INSERT/UPDATE/DELETE/MERGE counts as
 * numAffectedRows and leaves rows empty when there is no RETURNING clause.
 * The directory SqlExecutor contract is pg-shaped ({rows, rowCount}), and
 * PostgresDirectoryStore.deleteExpiredChallenges returns that rowCount, so
 * deriving it from rows.length would always report zero deletions.
 */
function executorReturning(result: {rows: unknown[]; numAffectedRows?: bigint}) {
  const db = {
    executeQuery: async () => result,
  } as unknown as ModulaDb
  return {executor: createKyselyDirectoryExecutor(db)}
}

describe('directory Kysely executor rowCount', () => {
  it('reports affected rows for a DELETE without RETURNING', async () => {
    const {executor} = executorReturning({rows: [], numAffectedRows: 3n})
    await expect(
      executor.query('DELETE FROM greenfield_directory_challenges WHERE expires_at <= $1', [
        '2026-12-17T00:00:00.000Z',
      ]),
    ).resolves.toEqual({rows: [], rowCount: 3})
  })

  it('keeps zero distinct from a missing count', async () => {
    const {executor} = executorReturning({rows: [], numAffectedRows: 0n})
    await expect(executor.query('DELETE FROM t WHERE false')).resolves.toEqual({
      rows: [],
      rowCount: 0,
    })
  })

  it('uses the returned rows for SELECT, where numAffectedRows is undefined', async () => {
    const rows = [{node_id: 'a'}, {node_id: 'b'}]
    const {executor} = executorReturning({rows})
    await expect(executor.query('SELECT node_id FROM t')).resolves.toEqual({rows, rowCount: 2})
  })
})
