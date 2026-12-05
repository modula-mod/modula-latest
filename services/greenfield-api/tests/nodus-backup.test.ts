import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {uuidv7} from '../src/lib/uuidv7.js'
import {
  decodeBase64url,
  isValidClientId,
  isValidKeySalt,
  isValidSnapshotKind,
  NODUS_BACKUP_MAX_SNAPSHOTS,
  NodusBackupService,
} from '../src/domains/nodus-backup/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4023',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4023',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

const b64 = (bytes: Buffer): string => bytes.toString('base64url')
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

describe('Nodus backup pure validation', () => {
  it('decodes strict base64url and rejects anything else', () => {
    const bytes = randomBytes(64)
    expect(decodeBase64url(b64(bytes))?.equals(bytes)).toBe(true)
    expect(decodeBase64url('')).toBeNull()
    expect(decodeBase64url('not base64!')).toBeNull()
    expect(decodeBase64url('ab==')).toBeNull()
    expect(decodeBase64url('ab cd')).toBeNull()
    expect(decodeBase64url('ab/cd')).toBeNull()
    expect(decodeBase64url('ab+cd')).toBeNull()
    expect(decodeBase64url(42)).toBeNull()
    expect(decodeBase64url(null)).toBeNull()
  })

  it('validates key salts as base64url of 16 bytes', () => {
    expect(isValidKeySalt(randomBytes(16).toString('base64url'))).toBe(true)
    expect(isValidKeySalt(randomBytes(15).toString('base64url'))).toBe(false)
    expect(isValidKeySalt(randomBytes(17).toString('base64url'))).toBe(false)
    expect(isValidKeySalt('')).toBe(false)
    expect(isValidKeySalt('AAAAAAAAAAAAAAAAAAAAAA+')).toBe(false)
  })

  it('validates kind and clientId pairing', () => {
    expect(isValidSnapshotKind('memory')).toBe(true)
    expect(isValidSnapshotKind('conversation')).toBe(true)
    expect(isValidSnapshotKind('knowledge')).toBe(false)
    expect(isValidSnapshotKind('')).toBe(false)
    expect(isValidClientId('memory', 'memory')).toBe(true)
    expect(isValidClientId('memory', randomUUID())).toBe(false)
    expect(isValidClientId('conversation', randomUUID())).toBe(true)
    expect(isValidClientId('conversation', 'memory')).toBe(false)
    expect(isValidClientId('conversation', '')).toBe(false)
    expect(isValidClientId('conversation', 'x'.repeat(65))).toBe(false)
  })
})

describeIfDb('Nodus encrypted backup integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let backup: NodusBackupService

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string}
  }

  const headersFor = (account: {accessToken: string}) => ({authorization: `Bearer ${account.accessToken}`})

  async function optIn(account: {accountId: string; accessToken: string}, keySalt = randomBytes(16).toString('base64url')) {
    const res = await app.inject({
      method: 'POST', url: '/v1/me/nodus/backup/opt-in',
      headers: headersFor(account), payload: {keySalt, keyVersion: 1},
    })
    expect(res.statusCode, res.body).toBe(200)
    return {keySalt, body: res.json().data}
  }

  /** Ciphertext here is random opaque bytes standing in for client-side AES-256-GCM output. The server never decrypts. */
  async function putSnapshot(
    account: {accessToken: string},
    kind: string,
    clientId: string,
    ciphertextBytes: Buffer,
    overrides: Record<string, unknown> = {},
  ) {
    return app.inject({
      method: 'PUT', url: `/v1/me/nodus/backup/snapshots/${kind}/${clientId}`,
      headers: headersFor(account),
      payload: {
        ciphertext: b64(ciphertextBytes),
        nonce: b64(randomBytes(12)),
        keyVersion: 1,
        clientUpdatedAt: new Date().toISOString(),
        ...overrides,
      },
    })
  }

  async function insertSnapshotRows(accountId: string, rows: Array<{kind: string; clientId: string; size: number}>) {
    const now = new Date()
    await db
      .insertInto('greenfield_nodus_backup_snapshots')
      .values(rows.map(row => {
        const ciphertext = randomBytes(row.size)
        return {
          snapshot_id: uuidv7(),
          account_id: accountId,
          kind: row.kind,
          client_id: row.clientId,
          ciphertext,
          nonce: randomBytes(12),
          key_version: 1,
          ciphertext_sha256: sha256(ciphertext),
          byte_size: row.size,
          client_updated_at: now,
          version: 1,
          created_at: now,
          updated_at: now,
        }
      }))
      .execute()
  }

  beforeAll(async () => {
    const env = configEnv({
      MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081',
    })
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    backup = new NodusBackupService(db)
    await app.ready()
  }, 120_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('applies the migration chain (tip 152) and reports schema_version 152', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('152')
    expect(await backup.getStatus('no-such-account')).toEqual({
      optedIn: false, keySalt: null, keyVersion: null, enabledAt: null, snapshots: [],
    })
  })

  it('requires opt-in before any snapshot write or read', async () => {
    const account = await createVerifiedAccount('nb-noopt-')
    const headers = headersFor(account)
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup', headers})).json().data).toEqual({
      optedIn: false, keySalt: null, keyVersion: null, enabledAt: null, snapshots: [],
    })
    const put = await putSnapshot(account, 'memory', 'memory', randomBytes(32))
    expect(put.statusCode).toBe(403)
    expect(put.json().error.code).toBe('FORBIDDEN')
    const get = await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})
    expect(get.statusCode).toBe(403)
    const del = await app.inject({method: 'DELETE', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})
    expect(del.statusCode).toBe(403)
  })

  it('requires auth for every backup route', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup'})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/me/nodus/backup/opt-in', payload: {keySalt: b64(randomBytes(16)), keyVersion: 1}})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/me/nodus/backup/opt-out', payload: {}})).statusCode).toBe(401)
    expect((await app.inject({method: 'PUT', url: '/v1/me/nodus/backup/snapshots/memory/memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory'})).statusCode).toBe(401)
    expect((await app.inject({method: 'DELETE', url: '/v1/me/nodus/backup/snapshots/memory/memory'})).statusCode).toBe(401)
  })

  it('opts in once, rejects a second opt-in, and validates the salt', async () => {
    const account = await createVerifiedAccount('nb-optin-')
    const headers = headersFor(account)
    for (const payload of [
      {keySalt: 'too-short', keyVersion: 1},
      {keySalt: b64(randomBytes(17)), keyVersion: 1},
      {keySalt: 'AAAAAAAAAAAAAAAAAAAAAA+', keyVersion: 1},
      {keySalt: b64(randomBytes(16)), keyVersion: 2},
      {keySalt: b64(randomBytes(16)), keyVersion: 0},
    ]) {
      const res = await app.inject({method: 'POST', url: '/v1/me/nodus/backup/opt-in', headers, payload})
      expect(res.statusCode, res.body).toBe(400)
    }
    const {keySalt, body} = await optIn(account)
    expect(body).toMatchObject({optedIn: true, keySalt, keyVersion: 1})
    expect(typeof body.enabledAt).toBe('string')
    const again = await app.inject({
      method: 'POST', url: '/v1/me/nodus/backup/opt-in',
      headers, payload: {keySalt: b64(randomBytes(16)), keyVersion: 1},
    })
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('CONFLICT')
  })

  it('round-trips a memory snapshot byte-identically and versions it', async () => {
    const account = await createVerifiedAccount('nb-round-')
    const headers = headersFor(account)
    await optIn(account)
    const ciphertext = randomBytes(1024)
    const nonce = randomBytes(12)
    const put = await app.inject({
      method: 'PUT', url: '/v1/me/nodus/backup/snapshots/memory/memory',
      headers,
      payload: {ciphertext: b64(ciphertext), nonce: b64(nonce), keyVersion: 1, clientUpdatedAt: '2026-11-28T10:00:00.000Z'},
    })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().data).toMatchObject({
      kind: 'memory', clientId: 'memory', version: 1, byteSize: 1024, ciphertextSha256: sha256(ciphertext), keyVersion: 1,
    })
    const get = await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})
    expect(get.statusCode).toBe(200)
    expect(get.json().data).toMatchObject({
      kind: 'memory', clientId: 'memory', version: 1,
      ciphertext: b64(ciphertext), nonce: b64(nonce), ciphertextSha256: sha256(ciphertext),
    })
    // Status lists metadata only — never ciphertext or nonce.
    const status = await app.inject({method: 'GET', url: '/v1/me/nodus/backup', headers})
    expect(status.json().data.snapshots).toHaveLength(1)
    expect(status.json().data.snapshots[0]).not.toHaveProperty('ciphertext')
    expect(status.json().data.snapshots[0]).not.toHaveProperty('nonce')
    expect(JSON.stringify(status.body)).not.toContain(b64(ciphertext))
    // expectedVersion bump: 1 -> 2, then a stale 1 conflicts with current metadata.
    const second = await putSnapshot(account, 'memory', 'memory', randomBytes(512), {expectedVersion: 1})
    expect(second.statusCode, second.body).toBe(200)
    expect(second.json().data.version).toBe(2)
    const stale = await putSnapshot(account, 'memory', 'memory', randomBytes(512), {expectedVersion: 1})
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('CONFLICT')
    expect(stale.json().error.details.snapshot).toMatchObject({kind: 'memory', clientId: 'memory', version: 2})
    expect(stale.json().error.details.snapshot).not.toHaveProperty('ciphertext')
    // Omitted expectedVersion is last-write-wins.
    const third = await putSnapshot(account, 'memory', 'memory', randomBytes(64))
    expect(third.statusCode).toBe(200)
    expect(third.json().data.version).toBe(3)
    // expectedVersion on a missing row creates at version 1.
    const fresh = await putSnapshot(account, 'conversation', randomUUID(), randomBytes(16), {expectedVersion: 7})
    expect(fresh.statusCode, fresh.body).toBe(200)
    expect(fresh.json().data.version).toBe(1)
  })

  it('rejects invalid snapshot payloads and kind/clientId pairings', async () => {
    const account = await createVerifiedAccount('nb-valid-')
    const headers = headersFor(account)
    await optIn(account)
    const conversationId = randomUUID()
    const cases: Array<{kind: string; clientId: string; payload: Record<string, unknown>; status: number}> = [
      {kind: 'memory', clientId: 'not-memory', payload: {}, status: 400},
      {kind: 'conversation', clientId: 'memory', payload: {}, status: 400},
      {kind: 'knowledge', clientId: 'memory', payload: {}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: '', nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: 'not base64!', nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(11)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(13)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)), keyVersion: 0, clientUpdatedAt: new Date().toISOString()}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: 'not-a-date'}, status: 400},
      {kind: 'memory', clientId: 'memory', payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: new Date().toISOString(), expectedVersion: 0}, status: 400},
      {kind: 'conversation', clientId: conversationId, payload: {ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)), keyVersion: 1, clientUpdatedAt: new Date().toISOString()}, status: 200},
    ]
    for (const {kind, clientId, payload, status: expected} of cases) {
      const res = await app.inject({
        method: 'PUT', url: `/v1/me/nodus/backup/snapshots/${kind}/${clientId}`,
        headers,
        payload: {
          ciphertext: b64(randomBytes(8)), nonce: b64(randomBytes(12)),
          keyVersion: 1, clientUpdatedAt: new Date().toISOString(), ...payload,
        },
      })
      expect(res.statusCode, `${kind}/${clientId} ${res.body}`).toBe(expected)
    }
  })

  it('enforces the 1 MiB per-snapshot limit at the boundary', async () => {
    const account = await createVerifiedAccount('nb-size-')
    await optIn(account)
    const exact = await putSnapshot(account, 'memory', 'memory', randomBytes(1_048_576))
    expect(exact.statusCode, exact.body).toBe(200)
    const over = await putSnapshot(account, 'conversation', randomUUID(), randomBytes(1_048_577))
    // The 1 MiB ceiling is enforced by the route schema before the handler runs (Fastify 400, no envelope).
    expect(over.statusCode).toBe(400)
  })

  it('enforces the 10 MiB per-account total, excluding the row being replaced', async () => {
    const account = await createVerifiedAccount('nb-total-')
    await optIn(account)
    const full = Array.from({length: 10}, () => ({kind: 'conversation', clientId: randomUUID(), size: 1_048_576}))
    await insertSnapshotRows(account.accountId, full)
    const over = await putSnapshot(account, 'memory', 'memory', randomBytes(16))
    expect(over.statusCode).toBe(400)
    expect(over.json().error.code).toBe('VALIDATION_FAILED')
    // Replacing one of the full rows with a small one succeeds: its old bytes stop counting.
    const replaced = await putSnapshot(account, 'conversation', full[0]!.clientId, randomBytes(16))
    expect(replaced.statusCode, replaced.body).toBe(200)
    expect(replaced.json().data.version).toBe(2)
  })

  it('enforces the 500 snapshot per-account count, excluding replaces', async () => {
    const account = await createVerifiedAccount('nb-count-')
    await optIn(account)
    const rows = Array.from({length: NODUS_BACKUP_MAX_SNAPSHOTS}, () => ({kind: 'conversation', clientId: randomUUID(), size: 16}))
    await insertSnapshotRows(account.accountId, rows)
    const over = await putSnapshot(account, 'memory', 'memory', randomBytes(16))
    expect(over.statusCode).toBe(400)
    expect(over.json().error.code).toBe('VALIDATION_FAILED')
    const replaced = await putSnapshot(account, 'conversation', rows[0]!.clientId, randomBytes(16))
    expect(replaced.statusCode, replaced.body).toBe(200)
  })

  it('isolates accounts: same unit, different ciphertext, no cross-reads', async () => {
    const a = await createVerifiedAccount('nb-iso-a-')
    const b = await createVerifiedAccount('nb-iso-b-')
    await optIn(a)
    await optIn(b)
    const bytesA = randomBytes(64)
    const bytesB = randomBytes(64)
    expect((await putSnapshot(a, 'memory', 'memory', bytesA)).statusCode).toBe(200)
    expect((await putSnapshot(b, 'memory', 'memory', bytesB)).statusCode).toBe(200)
    const getA = await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers: headersFor(a)})
    expect(getA.json().data.ciphertext).toBe(b64(bytesA))
    const getB = await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers: headersFor(b)})
    expect(getB.json().data.ciphertext).toBe(b64(bytesB))
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup', headers: headersFor(a)})).json().data.snapshots).toHaveLength(1)
  })

  it('deletes one snapshot at a time and 404s when it is gone', async () => {
    const account = await createVerifiedAccount('nb-del-')
    const headers = headersFor(account)
    await optIn(account)
    expect((await putSnapshot(account, 'memory', 'memory', randomBytes(32))).statusCode).toBe(200)
    const del = await app.inject({method: 'DELETE', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})
    expect(del.statusCode).toBe(200)
    expect(del.json().data).toEqual({deleted: true})
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})).statusCode).toBe(404)
    expect((await app.inject({method: 'DELETE', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})).statusCode).toBe(404)
  })

  it('opts out transactionally, audits it, and allows re-enrolment', async () => {
    const account = await createVerifiedAccount('nb-out-')
    const headers = headersFor(account)
    const {keySalt} = await optIn(account)
    expect((await putSnapshot(account, 'memory', 'memory', randomBytes(32))).statusCode).toBe(200)
    expect((await putSnapshot(account, 'conversation', randomUUID(), randomBytes(32))).statusCode).toBe(200)
    const out = await app.inject({method: 'POST', url: '/v1/me/nodus/backup/opt-out', headers, payload: {}})
    expect(out.statusCode).toBe(200)
    expect(out.json().data).toEqual({optedIn: false, deletedSnapshots: 2})
    const status = await app.inject({method: 'GET', url: '/v1/me/nodus/backup', headers})
    expect(status.json().data).toEqual({optedIn: false, keySalt: null, keyVersion: null, enabledAt: null, snapshots: []})
    expect((await app.inject({method: 'GET', url: '/v1/me/nodus/backup/snapshots/memory/memory', headers})).statusCode).toBe(403)
    const events = await db
      .selectFrom('audit_events')
      .select(['event_type', 'metadata'])
      .where('event_type', '=', 'nodus-backup.opted-out')
      .where('account_id', '=', account.accountId)
      .execute()
    expect(events.length).toBeGreaterThanOrEqual(1)
    expect((events.at(-1)?.metadata as Record<string, unknown> | undefined)).toMatchObject({deletedSnapshots: 2})
    // Idempotent: a second opt-out reports zero deletions, and the account can opt in again.
    const outAgain = await app.inject({method: 'POST', url: '/v1/me/nodus/backup/opt-out', headers, payload: {}})
    expect(outAgain.statusCode).toBe(200)
    expect(outAgain.json().data).toEqual({optedIn: false, deletedSnapshots: 0})
    const {keySalt: newSalt} = await optIn(account, randomBytes(16).toString('base64url'))
    expect(newSalt).not.toBe(keySalt)
  })
})
