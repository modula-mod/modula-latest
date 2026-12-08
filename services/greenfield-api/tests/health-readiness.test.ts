import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import type {AppConfig} from '../src/config/index.js'
import type {ModulaDb} from '../src/database/client.js'
import {checkReadiness} from '../src/domains/system/health.js'
import {migrateStatus} from '../src/database/migrate.js'

vi.mock('../src/database/migrate.js', () => ({
  migrateStatus: vi.fn(),
}))

const mockedMigrateStatus = vi.mocked(migrateStatus)

type MigrationStatus = Awaited<ReturnType<typeof migrateStatus>>

function stubDb(seedValue: string | null): ModulaDb {
  const chain = {
    select: () => chain,
    where: () => chain,
    limit: () => chain,
    execute: async () => [],
    executeTakeFirst: async () => (seedValue === null ? undefined : {value: seedValue}),
  }
  return {selectFrom: () => chain} as unknown as ModulaDb
}

function stubConfig(mediaRoot: string, expectedMigration?: string): AppConfig {
  return {
    migratorDatabaseUrl: 'postgresql://localhost:5432/readiness-test',
    expectedMigration,
    mediaRoot,
    minStorageFreeBytes: 0,
  } as unknown as AppConfig
}

describe('checkReadiness migration direction', () => {
  let mediaRoot: string

  beforeAll(async () => {
    mediaRoot = await mkdtemp(join(tmpdir(), 'health-readiness-'))
  })

  afterAll(async () => {
    await rm(mediaRoot, {recursive: true, force: true})
  })

  beforeEach(() => {
    mockedMigrateStatus.mockReset()
  })

  function setStatus(status: MigrationStatus) {
    mockedMigrateStatus.mockResolvedValue(status)
  }

  it('reports not ready when an applied migration file was tampered with (H4)', async () => {
    setStatus({
      applied: ['001_initial'],
      pending: [],
      unknown: [],
      tampered: ['001_initial'],
    })
    const result = await checkReadiness(stubDb('test-seed'), stubConfig(mediaRoot, '001_initial'))
    expect(result).toEqual({ok: false, reason: 'migration checksum mismatch'})
  })

  it('reports ready when the schema is ahead of the code (rollback case)', async () => {
    setStatus({
      applied: [
        '001_initial',
        '091_greenfield_online_signing_authority',
        '095_publisher_signing_integration_completion',
      ],
      pending: [],
      unknown: ['095_publisher_signing_integration_completion'],
      tampered: [],
    })
    const result = await checkReadiness(
      stubDb('test-seed'),
      stubConfig(mediaRoot, '091_greenfield_online_signing_authority'),
    )
    expect(result).toEqual({ok: true})
  })

  it('tolerates unknown migrations even when the applied tip is known', async () => {
    setStatus({
      applied: [
        '001_initial',
        '092_unknown_to_code',
        '095_publisher_signing_integration_completion',
      ],
      pending: [],
      unknown: ['092_unknown_to_code'],
      tampered: [],
    })
    const result = await checkReadiness(
      stubDb('test-seed'),
      stubConfig(mediaRoot, '095_publisher_signing_integration_completion'),
    )
    expect(result).toEqual({ok: true})
  })

  it('reports ready when the schema matches the expected tip', async () => {
    setStatus({
      applied: ['001_initial', '091_greenfield_online_signing_authority'],
      pending: [],
      unknown: [],
      tampered: [],
    })
    const result = await checkReadiness(
      stubDb('test-seed'),
      stubConfig(mediaRoot, '091_greenfield_online_signing_authority'),
    )
    expect(result).toEqual({ok: true})
  })

  it('fails when the schema is behind the code', async () => {
    setStatus({
      applied: ['001_initial'],
      pending: ['091_greenfield_online_signing_authority'],
      unknown: [],
      tampered: [],
    })
    const result = await checkReadiness(stubDb('test-seed'), stubConfig(mediaRoot))
    expect(result).toEqual({ok: false, reason: 'pending migrations'})
  })

  it('still fails on migration mismatch when the applied tip is known', async () => {
    setStatus({
      applied: ['001_initial', '091_greenfield_online_signing_authority'],
      pending: [],
      unknown: [],
      tampered: [],
    })
    const result = await checkReadiness(
      stubDb('test-seed'),
      stubConfig(mediaRoot, '095_publisher_signing_integration_completion'),
    )
    expect(result).toEqual({ok: false, reason: 'migration mismatch'})
  })

  it('fails when the seed is missing', async () => {
    setStatus({
      applied: ['001_initial', '091_greenfield_online_signing_authority'],
      pending: [],
      unknown: [],
      tampered: [],
    })
    const result = await checkReadiness(
      stubDb(null),
      stubConfig(mediaRoot, '091_greenfield_online_signing_authority'),
    )
    expect(result).toEqual({ok: false, reason: 'seed missing'})
  })
})
