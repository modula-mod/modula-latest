import {describe, expect, it} from 'vitest'
import {
  DirectoryError,
  MemoryDirectoryStore,
  PostgresDirectoryStore,
  type SqlExecutor,
  type StoredDirectoryRecord,
} from '@modula/greenfield-directory'

/**
 * A re-issued manifest may change a node's short name. The service checks
 * the name holder first, but that check and the update are not one atomic
 * step: a concurrent registration or re-issue can take the name in
 * between, and then the database unique constraint is the only guard
 * left. That race must answer the same 409 SHORT_NAME_UNAVAILABLE as the
 * checked path (and as insertRecord already does), never a raw Postgres
 * 23505 that the HTTP guard cannot map and the route turns into a 500.
 */

const NOW = '2026-12-16T16:00:00.000Z'

function record(nodeId: string, shortName: string): StoredDirectoryRecord {
  return {
    node_id: nodeId,
    short_name: shortName,
    manifest_digest: 'sha256:fixture',
    manifest_expires_at: '2027-01-01T00:00:00.000Z',
    status: 'certified',
    trust_level: 'certified',
    operator: {name: 'Fixture', contact: 'fixture@example.invalid'},
    api_base_url: 'https://fixture.example.invalid',
    capabilities: {} as StoredDirectoryRecord['capabilities'],
    registered_at: NOW,
    certified_at: NOW,
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: '2027-01-01T00:00:00.000Z',
    quarantined_at: null,
    quarantine_reason: null,
    quarantined_by: null,
    status_before_quarantine: null,
    manifest: {} as StoredDirectoryRecord['manifest'],
    updated_at: NOW,
  }
}

function uniqueViolation(): Error & {code: string} {
  const error = new Error(
    'duplicate key value violates unique constraint "greenfield_directory_records_short_name_key"',
  ) as Error & {code: string}
  error.code = '23505'
  return error
}

function throwingExecutor(error: unknown): SqlExecutor {
  return {
    async query() {
      throw error
    },
  }
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

describe('directory short-name update race', () => {
  it('maps a Postgres unique violation on a short-name update to 409 SHORT_NAME_UNAVAILABLE', async () => {
    const store = new PostgresDirectoryStore(throwingExecutor(uniqueViolation()))
    const error = await caught(() =>
      store.updateRecord('node-a', {short_name: 'taken', updated_at: NOW}),
    )
    expect(error).toBeInstanceOf(DirectoryError)
    expect((error as DirectoryError).reason).toBe('SHORT_NAME_UNAVAILABLE')
    expect((error as DirectoryError).status).toBe(409)
  })

  it('does not mask other Postgres failures, or a unique violation with no short name in the patch', async () => {
    const outage = new Error('connection terminated')
    const down = new PostgresDirectoryStore(throwingExecutor(outage))
    expect(await caught(() => down.updateRecord('node-a', {short_name: 'taken'}))).toBe(outage)

    // node_id is the primary key and never in the patch, so a 23505 on a
    // patch without short_name is not a short-name race and must surface
    // as itself rather than be relabelled.
    const raw = uniqueViolation()
    const store = new PostgresDirectoryStore(throwingExecutor(raw))
    expect(await caught(() => store.updateRecord('node-a', {status: 'suspended'}))).toBe(raw)
  })

  it('still returns the updated Postgres record on success', async () => {
    const row = {...record('node-a', 'renamed')}
    const executor: SqlExecutor = {
      async query() {
        return {rows: [row], rowCount: 1}
      },
    }
    const store = new PostgresDirectoryStore(executor)
    const updated = await store.updateRecord('node-a', {short_name: 'renamed', updated_at: NOW})
    expect(updated?.node_id).toBe('node-a')
    expect(updated?.short_name).toBe('renamed')
  })

  it('answers the same 409 from the memory store and leaves the record unchanged', async () => {
    const store = new MemoryDirectoryStore()
    await store.insertRecord(record('node-a', 'alpha'))
    await store.insertRecord(record('node-b', 'beta'))
    const error = await caught(() => store.updateRecord('node-a', {short_name: 'beta'}))
    expect(error).toBeInstanceOf(DirectoryError)
    expect((error as DirectoryError).reason).toBe('SHORT_NAME_UNAVAILABLE')
    expect((error as DirectoryError).status).toBe(409)
    expect((await store.getRecordByNodeId('node-a'))?.short_name).toBe('alpha')
  })

  it('keeps free renames, keeping your own name, and unknown nodes working in memory', async () => {
    const store = new MemoryDirectoryStore()
    await store.insertRecord(record('node-a', 'alpha'))
    expect((await store.updateRecord('node-a', {short_name: 'alpha'}))?.short_name).toBe('alpha')
    expect((await store.updateRecord('node-a', {short_name: 'renamed'}))?.short_name).toBe('renamed')
    expect(await store.updateRecord('node-missing', {short_name: 'free'})).toBeNull()
  })
})
