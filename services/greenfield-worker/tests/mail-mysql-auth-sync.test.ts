import {randomBytes} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from 'kysely'
import type {Database, ModulaWorkerDb} from '../src/database.js'
import type {WorkerConfig} from '../src/config.js'
import {loadConfig} from '../src/config.js'
import {PermanentJobError, TransientJobError} from '../src/jobs/errors.js'
import {encryptMailboxSecret} from '../src/mail/credential-crypto.js'
import {ModulaMailProvisioner, type MailProviderAdapter} from '../src/mail/provisioner.js'
import {
  MAIL_MYSQL_AUTH_SYNC_JOB_TYPE,
  MAIL_MYSQL_AUTH_SYNC_MAX_ATTEMPTS,
  MAILBOX_AUTH_UPSERT_SQL,
  MysqlMailboxAuthStore,
  buildMailboxAuthRow,
  enqueueMailboxAuthSync,
  handleMailIdentitySyncMysqlAuth,
  mailboxAuthUpsertParams,
  syncMailboxAuthRow,
  type MailboxAuthStore,
} from '../src/mail/mailbox-auth-sync.js'

// Unit tests for the MySQL auth-row sync. No live database is involved:
// Postgres is a canned Kysely driver (records every statement, returns
// scripted rows) and MySQL is a fake pool — so this suite runs in CI under
// the existing `pnpm worker:test` step. The real mysql2 path against a
// disposable MariaDB was verified separately on the VPS (see the PR body).

const TEST_KEY = randomBytes(32)
const TEST_SECRET = 'test-mailbox-secret-alice-0123456789abcdef'
const IDENTITY_ID = 'mail-identity-test-1'
const ACCOUNT_ID = 'account-test-1'

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    mailProvisionerMode: 'hestia-api',
    mailDomain: 'modula.digital',
    mailDefaultQuotaBytes: 1_073_741_824,
    mailboxCredentialKeysByVersion: new Map([[1, TEST_KEY]]),
    mailMysqlHost: '172.21.0.1',
    mailMysqlPort: 3306,
    mailMysqlDatabase: 'andrei_modula_core',
    mailMysqlUser: 'modula_mail_sync',
    mailMysqlPassword: 'test-mysql-password',
    ...overrides,
  } as WorkerConfig
}

type CannedRow = Record<string, unknown>

/** A Kysely connection that records every statement and answers from a script. */
class RecordingConnection implements DatabaseConnection {
  executed: {sql: string; parameters: readonly unknown[]}[] = []

  constructor(private readonly respond: (sql: string) => CannedRow[] | undefined) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.executed.push({sql: compiledQuery.sql, parameters: compiledQuery.parameters})
    return {rows: (this.respond(compiledQuery.sql) ?? []) as R[]}
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('streaming is not used in these tests')
  }
}

class CannedDriver extends DummyDriver {
  constructor(private readonly connection: RecordingConnection) {
    super()
  }

  override async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }
}

function cannedDb(respond: (sql: string) => CannedRow[] | undefined): {
  db: ModulaWorkerDb
  connection: RecordingConnection
} {
  const connection = new RecordingConnection(respond)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new CannedDriver(connection),
      createIntrospector: (inner: Kysely<unknown>) => new PostgresIntrospector(inner),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return {db: db as ModulaWorkerDb, connection}
}

function identityRow(state: string, providerReference: string | null): CannedRow {
  return {
    mail_identity_id: IDENTITY_ID,
    account_id: ACCOUNT_ID,
    contact_identity_id: null,
    local_part: 'alice',
    domain: 'modula.digital',
    address: 'alice@modula.digital',
    state,
    provider: 'hestia',
    provider_reference: providerReference,
    quota_bytes: 1_073_741_824,
    storage_used_bytes: 0,
  }
}

function credentialRow(): CannedRow {
  const encrypted = encryptMailboxSecret(new Map([[1, TEST_KEY]]), TEST_SECRET)
  return {
    credential_id: 'mailbox-cred-test-1',
    encrypted_secret: encrypted.ciphertext,
    encryption_key_version: '1',
  }
}

class FakeAdapter implements MailProviderAdapter {
  readonly providerId = 'hestia'
  provisionCalls = 0
  changePasswordCalls = 0

  async health() {
    return {status: 'healthy' as const, provider: this.providerId}
  }

  async availability() {
    return {available: true, reason: null}
  }

  async provision() {
    this.provisionCalls += 1
    return {providerReference: 'hestia:andrei:modula.digital:alice', storageUsedBytes: 0}
  }

  async adopt(input: {providerReference: string}) {
    return {providerReference: input.providerReference}
  }

  async suspend(input: {localPart: string}) {
    return {providerReference: `hestia:andrei:modula.digital:${input.localPart}`}
  }

  async resume(input: {localPart: string}) {
    return {providerReference: `hestia:andrei:modula.digital:${input.localPart}`}
  }

  async forward(input: {localPart: string}) {
    return {providerReference: `hestia:andrei:modula.digital:${input.localPart}`}
  }

  async release(input: {localPart: string}) {
    return {providerReference: `hestia:andrei:modula.digital:${input.localPart}:released`}
  }

  async changePassword() {
    this.changePasswordCalls += 1
    return {providerReference: 'hestia:andrei:modula.digital:alice', storageUsedBytes: 0}
  }
}

function syncJobInserts(connection: RecordingConnection): {sql: string; parameters: readonly unknown[]}[] {
  return connection.executed.filter(entry => entry.sql.includes('INSERT INTO background_jobs'))
}

function syncJobPayloads(connection: RecordingConnection): unknown[] {
  return syncJobInserts(connection)
    .map(entry => entry.parameters.find(param => typeof param === 'string' && param.includes('mailIdentityId')))
    .filter((param): param is string => typeof param === 'string')
    .map(param => JSON.parse(param) as unknown)
}

describe('buildMailboxAuthRow', () => {
  it('maps the identity and the live secret to the auth row', () => {
    const row = buildMailboxAuthRow(
      {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: 1_073_741_824},
      TEST_SECRET,
    )
    expect(row.email).toBe('alice@modula.digital')
    expect(row.localPart).toBe('alice')
    expect(row.domain).toBe('modula.digital')
    expect(row.plaintextPassword).toBe(TEST_SECRET)
    expect(row.quotaMb).toBe(1024)
    expect(row.passwordHash).toMatch(/^\{SHA512-CRYPT\}\$6\$[a-zA-Z0-9./]{16}\$[a-zA-Z0-9./]{86}$/)
  })

  it('uses a fresh salt per row, so a rotation changes the hash even for the same secret', () => {
    const identity = {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: null}
    expect(buildMailboxAuthRow(identity, TEST_SECRET).passwordHash).not.toBe(
      buildMailboxAuthRow(identity, TEST_SECRET).passwordHash,
    )
  })

  it('falls back to the 1 GiB default quota when the identity has none', () => {
    const row = buildMailboxAuthRow(
      {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: null},
      TEST_SECRET,
    )
    expect(row.quotaMb).toBe(1024)
  })
})

describe('MAILBOX_AUTH_UPSERT_SQL', () => {
  it('upserts by the email unique key and never resets used_quota', () => {
    expect(MAILBOX_AUTH_UPSERT_SQL).toContain('ON DUPLICATE KEY UPDATE')
    expect(MAILBOX_AUTH_UPSERT_SQL).toContain('`password`')
    expect(MAILBOX_AUTH_UPSERT_SQL).not.toMatch(/used_quota\s*=/)
    expect(MAILBOX_AUTH_UPSERT_SQL).toContain("'hestia'")
    expect(MAILBOX_AUTH_UPSERT_SQL).toContain("'active'")
  })

  it('binds eight parameters in the same order the row builder produces', () => {
    const row = buildMailboxAuthRow(
      {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: 1_073_741_824},
      TEST_SECRET,
    )
    const params = mailboxAuthUpsertParams(row)
    expect(params).toHaveLength(8)
    expect(params[0]).toBe('alice')
    expect(params[1]).toBe('alice@modula.digital')
    expect(params[2]).toBe('alice')
    expect(params[3]).toBe('modula.digital')
    expect(params[4]).toBe(row.passwordHash)
    expect(params[5]).toBe(TEST_SECRET)
    expect(params[6]).toBe(1024)
    expect(params[7]).toBe(1024)
    expect(MAILBOX_AUTH_UPSERT_SQL.split('?')).toHaveLength(9)
  })
})

describe('MysqlMailboxAuthStore', () => {
  it('executes the upsert with the row params and always closes the pool', async () => {
    const calls: {sql: string; params: unknown[]}[] = []
    let ended = 0
    const store = new MysqlMailboxAuthStore(
      {host: '172.21.0.1', port: 3306, user: 'u', password: 'p', database: 'andrei_modula_core'},
      () => ({
        execute: async (sqlText: string, params: unknown[]) => {
          calls.push({sql: sqlText, params})
        },
        end: async () => {
          ended += 1
        },
      }),
    )
    const row = buildMailboxAuthRow(
      {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: 1_073_741_824},
      TEST_SECRET,
    )
    await store.upsertRow(row)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toBe(MAILBOX_AUTH_UPSERT_SQL)
    expect(calls[0]!.params).toEqual(mailboxAuthUpsertParams(row))
    expect(ended).toBe(1)
  })

  it('still closes the pool when the upsert throws', async () => {
    let ended = 0
    const store = new MysqlMailboxAuthStore({host: 'h', user: 'u', password: 'p', database: 'd'}, () => ({
      execute: async () => {
        throw new Error('connect ECONNREFUSED 172.21.0.1:3306')
      },
      end: async () => {
        ended += 1
      },
    }))
    const row = buildMailboxAuthRow(
      {local_part: 'alice', domain: 'modula.digital', address: 'alice@modula.digital', quota_bytes: null},
      TEST_SECRET,
    )
    await expect(store.upsertRow(row)).rejects.toThrow('ECONNREFUSED')
    expect(ended).toBe(1)
  })
})

describe('enqueueMailboxAuthSync', () => {
  it('inserts one pending sync job carrying only the identity id', async () => {
    const {db, connection} = cannedDb(() => undefined)
    await enqueueMailboxAuthSync(db, makeConfig(), IDENTITY_ID)
    const inserts = syncJobInserts(connection)
    expect(inserts).toHaveLength(1)
    expect(inserts[0]!.parameters).toContain(MAIL_MYSQL_AUTH_SYNC_JOB_TYPE)
    expect(inserts[0]!.parameters).toContain(MAIL_MYSQL_AUTH_SYNC_MAX_ATTEMPTS)
    expect(syncJobPayloads(connection)).toEqual([{mailIdentityId: IDENTITY_ID}])
    expect(inserts[0]!.sql).toContain('WHERE NOT EXISTS')
  })

  it('is a no-op for dry-run provisioning (no real provider account, no row to sync)', async () => {
    const {db, connection} = cannedDb(() => undefined)
    await enqueueMailboxAuthSync(db, makeConfig({mailProvisionerMode: 'dry-run'}), IDENTITY_ID)
    expect(syncJobInserts(connection)).toHaveLength(0)
  })
})

describe('provisioner wiring', () => {
  function provisionDb(identityState: string, providerReference: string | null) {
    return cannedDb(sql => {
      if (sql.includes('greenfield_mail_identity_requests') && sql.includes('RETURNING')) {
        return [{request_id: 'req-1', mail_identity_id: IDENTITY_ID, account_id: ACCOUNT_ID, request_type: 'provision', payload: {}}]
      }
      if (sql.trimStart().startsWith('select') && sql.includes('greenfield_mail_identities')) {
        return [identityRow(identityState, providerReference)]
      }
      return undefined
    })
  }

  it('provision() enqueues the auth sync in the same transaction as the credential', async () => {
    const {db, connection} = provisionDb('queued', null)
    const adapter = new FakeAdapter()
    await new ModulaMailProvisioner(db, makeConfig(), {adapter}).provision('req-1')
    expect(adapter.provisionCalls).toBe(1)
    expect(syncJobPayloads(connection)).toEqual([{mailIdentityId: IDENTITY_ID}])
  })

  it('provision() enqueues the auth sync on the idempotent re-provision path too', async () => {
    const {db, connection} = provisionDb('active', 'hestia:andrei:modula.digital:alice')
    const adapter = new FakeAdapter()
    await new ModulaMailProvisioner(db, makeConfig(), {adapter}).provision('req-1')
    expect(adapter.provisionCalls).toBe(0)
    expect(syncJobPayloads(connection)).toEqual([{mailIdentityId: IDENTITY_ID}])
  })

  it('provision() in dry-run mode provisions but enqueues no sync job', async () => {
    const {db, connection} = provisionDb('queued', null)
    const adapter = new FakeAdapter()
    await new ModulaMailProvisioner(db, makeConfig({mailProvisionerMode: 'dry-run'}), {adapter}).provision('req-1')
    expect(adapter.provisionCalls).toBe(1)
    expect(syncJobInserts(connection)).toHaveLength(0)
  })

  it('rotateCredential() enqueues the auth sync in the same transaction as the new credential', async () => {
    const {db, connection} = cannedDb(sql => {
      if (sql.trimStart().startsWith('select') && sql.includes('greenfield_mail_identities')) {
        return [identityRow('active', 'hestia:andrei:modula.digital:alice')]
      }
      return undefined
    })
    const adapter = new FakeAdapter()
    await new ModulaMailProvisioner(db, makeConfig(), {adapter}).rotateCredential(IDENTITY_ID)
    expect(adapter.changePasswordCalls).toBe(1)
    expect(syncJobPayloads(connection)).toEqual([{mailIdentityId: IDENTITY_ID}])
  })
})

describe('syncMailboxAuthRow', () => {
  function syncDb(): {db: ModulaWorkerDb; connection: RecordingConnection} {
    return cannedDb(sql => {
      if (sql.trimStart().startsWith('select') && sql.includes('greenfield_mail_identities')) {
        return [identityRow('active', 'hestia:andrei:modula.digital:alice')]
      }
      if (sql.trimStart().startsWith('select') && sql.includes('greenfield_mailbox_credentials')) {
        return [credentialRow()]
      }
      return undefined
    })
  }

  it('decrypts the live credential and upserts the row with the live secret', async () => {
    const {db, connection} = syncDb()
    const seen: {email: string; plaintextPassword: string; passwordHash: string; quotaMb: number}[] = []
    const store: MailboxAuthStore = {
      upsertRow: async row => {
        seen.push(row)
      },
    }
    await syncMailboxAuthRow(db, makeConfig(), IDENTITY_ID, store)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.email).toBe('alice@modula.digital')
    expect(seen[0]!.plaintextPassword).toBe(TEST_SECRET)
    expect(seen[0]!.passwordHash).toMatch(/^\{SHA512-CRYPT\}\$6\$[a-zA-Z0-9./]{16}\$[a-zA-Z0-9./]{86}$/)
    expect(seen[0]!.quotaMb).toBe(1024)
    expect(connection.executed.some(entry => entry.sql.toLowerCase().includes('insert into "greenfield_mail_identity_events"'))).toBe(true)
  })

  it('fails closed and permanent when MySQL is not configured', async () => {
    const {db} = syncDb()
    const config = makeConfig({mailMysqlUser: undefined, mailMysqlPassword: undefined})
    await expect(syncMailboxAuthRow(db, config, IDENTITY_ID)).rejects.toMatchObject({
      code: 'MAIL_MYSQL_AUTH_SYNC_NOT_CONFIGURED',
    })
    try {
      await syncMailboxAuthRow(db, config, IDENTITY_ID)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(PermanentJobError)
    }
  })

  it('treats a MySQL failure as transient so the job retries', async () => {
    const {db} = syncDb()
    const store: MailboxAuthStore = {
      upsertRow: async () => {
        throw new Error('connect ECONNREFUSED 172.21.0.1:3306')
      },
    }
    try {
      await syncMailboxAuthRow(db, makeConfig(), IDENTITY_ID, store)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(TransientJobError)
      expect((error as TransientJobError).code).toBe('MAIL_MYSQL_AUTH_SYNC_FAILURE')
    }
  })

  it('fails permanent when the identity is missing', async () => {
    const {db} = cannedDb(() => undefined)
    const store: MailboxAuthStore = {
      upsertRow: async () => {
        expect.unreachable()
      },
    }
    await expect(syncMailboxAuthRow(db, makeConfig(), 'no-such-identity', store)).rejects.toMatchObject({
      code: 'MAIL_IDENTITY_NOT_FOUND',
    })
  })

  it('fails permanent when no live credential is stored', async () => {
    const {db} = cannedDb(sql => {
      if (sql.trimStart().startsWith('select') && sql.includes('greenfield_mail_identities')) {
        return [identityRow('active', 'hestia:andrei:modula.digital:alice')]
      }
      return undefined
    })
    const store: MailboxAuthStore = {
      upsertRow: async () => {
        expect.unreachable()
      },
    }
    await expect(syncMailboxAuthRow(db, makeConfig(), IDENTITY_ID, store)).rejects.toMatchObject({
      code: 'MAILBOX_CREDENTIAL_UNAVAILABLE',
    })
  })

  it('handleMailIdentitySyncMysqlAuth rejects a payload without an identity id', async () => {
    const {db} = syncDb()
    await expect(handleMailIdentitySyncMysqlAuth(db, makeConfig(), {})).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })
})

describe('loadConfig mail MySQL settings', () => {
  const baseEnv = {
    NODE_ENV: 'test',
    MODULA_DATABASE_URL: 'postgresql://modula:modula@localhost:5432/modula_test',
  }

  it('defaults to the bridge gateway and the Hestia database', () => {
    const config = loadConfig(baseEnv)
    expect(config.mailMysqlHost).toBe('172.21.0.1')
    expect(config.mailMysqlPort).toBe(3306)
    expect(config.mailMysqlDatabase).toBe('andrei_modula_core')
    expect(config.mailMysqlUser).toBeUndefined()
    expect(config.mailMysqlPassword).toBeUndefined()
  })

  it('refuses a MySQL user without a password (and vice versa)', () => {
    expect(() => loadConfig({...baseEnv, MODULA_MAIL_MYSQL_USER: 'u'})).toThrow(
      'MODULA_MAIL_MYSQL_USER and MODULA_MAIL_MYSQL_PASSWORD must be set together',
    )
    expect(() => loadConfig({...baseEnv, MODULA_MAIL_MYSQL_PASSWORD: 'p'})).toThrow(
      'MODULA_MAIL_MYSQL_USER and MODULA_MAIL_MYSQL_PASSWORD must be set together',
    )
  })

  it('accepts the pair together and honours host/port/database overrides', () => {
    const config = loadConfig({
      ...baseEnv,
      MODULA_MAIL_MYSQL_HOST: '10.0.0.9',
      MODULA_MAIL_MYSQL_PORT: '3307',
      MODULA_MAIL_MYSQL_USER: 'modula_mail_sync',
      MODULA_MAIL_MYSQL_PASSWORD: 'test-mysql-password',
      MODULA_MAIL_MYSQL_DATABASE: 'andrei_modula_core',
    })
    expect(config.mailMysqlHost).toBe('10.0.0.9')
    expect(config.mailMysqlPort).toBe(3307)
    expect(config.mailMysqlUser).toBe('modula_mail_sync')
    expect(config.mailMysqlPassword).toBe('test-mysql-password')
  })
})
