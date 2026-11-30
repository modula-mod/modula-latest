import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runSessionExpirySweep} from '../src/sessions/expiry.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('session expiry sweep (live Postgres)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID().replaceAll('-', '')
  const accountId = `session-expiry-${suffix}`.slice(0, 36)
  const now = new Date('2026-11-30T12:00:00.000Z')
  const expiredAt = new Date('2026-11-01T12:00:00.000Z')
  const liveAt = new Date('2026-12-30T12:00:00.000Z')
  const sessionIds: string[] = []

  async function seedSession(status: 'active' | 'revoked' | 'expired', expiresAt: Date): Promise<string> {
    const sessionId = `sess-exp-${randomUUID().replaceAll('-', '').slice(0, 20)}`
    await db.insertInto('greenfield_sessions').values({
      session_id: sessionId,
      account_id: accountId,
      status,
      family_id: randomUUID(),
      created_at: expiredAt,
      expires_at: expiresAt,
      last_seen_at: expiredAt,
    } as any).execute()
    sessionIds.push(sessionId)
    return sessionId
  }

  async function sessionStatus(sessionId: string): Promise<string | undefined> {
    const row = await db.selectFrom('greenfield_sessions').select('status').where('session_id', '=', sessionId).executeTakeFirst()
    return row?.status
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId,
      primary_handle: `sexp${suffix}`.slice(0, 24),
      status: 'active',
      is_test_account: true,
      created_at: now,
      updated_at: now,
    } as any).execute()
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('greenfield_sessions').where('account_id', '=', accountId).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_accounts').where('account_id', '=', accountId).execute().catch(() => undefined)
      await db.destroy()
    }
  })

  it('marks expired-but-active rows expired and leaves live rows untouched', async () => {
    const deadActive = await seedSession('active', expiredAt)
    const deadActive2 = await seedSession('active', expiredAt)
    const liveActive = await seedSession('active', liveAt)
    const deadRevoked = await seedSession('revoked', expiredAt)
    const alreadyExpired = await seedSession('expired', expiredAt)

    const result = await runSessionExpirySweep(db, {now, batchSize: 200})
    expect(result.expired).toBe(2)

    expect(await sessionStatus(deadActive)).toBe('expired')
    expect(await sessionStatus(deadActive2)).toBe('expired')
    // Live rows are untouched — no status change, no revocation.
    expect(await sessionStatus(liveActive)).toBe('active')
    // Rows that were already terminal keep their status.
    expect(await sessionStatus(deadRevoked)).toBe('revoked')
    expect(await sessionStatus(alreadyExpired)).toBe('expired')

    // Idempotent: a second pass with nothing newly expired expires 0 rows.
    expect(await runSessionExpirySweep(db, {now, batchSize: 200})).toEqual({expired: 0})
    expect(await sessionStatus(liveActive)).toBe('active')
  })

  it('bounds each pass to batchSize, oldest first', async () => {
    const older = await seedSession('active', new Date('2026-10-01T12:00:00.000Z'))
    const newer = await seedSession('active', new Date('2026-11-15T12:00:00.000Z'))
    const newest = await seedSession('active', new Date('2026-11-29T12:00:00.000Z'))

    expect(await runSessionExpirySweep(db, {now, batchSize: 2})).toEqual({expired: 2})
    expect(await sessionStatus(older)).toBe('expired')
    expect(await sessionStatus(newer)).toBe('expired')
    expect(await sessionStatus(newest)).toBe('active')

    expect(await runSessionExpirySweep(db, {now, batchSize: 2})).toEqual({expired: 1})
    expect(await sessionStatus(newest)).toBe('expired')
  })
})
