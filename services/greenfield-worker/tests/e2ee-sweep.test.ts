import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runE2eeEnvelopeSweepPass} from '../src/e2ee/sweep.js'

// P14 audit R7: the API's sweepExpired existed with no caller, so expired
// disappearing-message ciphertext was never physically deleted. The fix
// is a worker periodic pass; these tests pin both the registration and
// the delete semantics.
describe('P14 E2EE envelope sweep registration (no database needed)', () => {
  it('worker main registers the e2ee sweep as a periodic pass and stops it on shutdown', async () => {
    const main = await readFile(join(process.cwd(), 'src/main.ts'), 'utf8')
    expect(main).toContain("import {runE2eeEnvelopeSweepPass} from './e2ee/sweep.js'")
    expect(main).toContain('const e2eeSweep = startPeriodic(')
    expect(main).toContain('runE2eeEnvelopeSweepPass(db)')
    expect(main).toContain('config.e2eeSweepIntervalMs')
    expect(main).toContain('await e2eeSweep.stop()')
  })

  it('worker config exposes the e2ee sweep interval with an env override', async () => {
    const config = await readFile(join(process.cwd(), 'src/config.ts'), 'utf8')
    expect(config).toContain('MODULA_WORKER_E2EE_SWEEP_INTERVAL_MS')
    expect(config).toContain('e2eeSweepIntervalMs')
  })
})

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeDb = testDatabaseUrl ? describe : describe.skip

describeDb('P14 E2EE envelope sweep pass (live Postgres)', () => {
  let db: ModulaWorkerDb

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl!)
    db = createDb(testDatabaseUrl!)
  }, 180_000)

  afterAll(async () => {
    await db?.destroy()
  })

  it('physically deletes expired envelopes and leaves unexpired and non-expiring ones', async () => {
    const conversationId = randomUUID()
    const expiredId = randomUUID()
    const liveId = randomUUID()
    const noExpiryId = randomUUID()
    const now = new Date()
    // The envelope table has FKs to actors and conversations (migration
    // 165), so seed the minimal parent rows first.
    const suffix = randomUUID().replace(/-/g, '').slice(0, 16)
    const senderId = `e2ee-sweep-sender-${suffix}`
    const recipientId = `e2ee-sweep-recipient-${suffix}`
    for (const [actorId, label] of [[senderId, 'sender'], [recipientId, 'recipient']] as const) {
      await db.insertInto('greenfield_accounts').values({
        account_id: `e2ee-sweep-acct-${label}-${suffix}`, primary_handle: `e2eesweep${label}${suffix}`.slice(0, 30),
        status: 'active', is_test_account: true, created_at: now, updated_at: now,
      } as never).execute()
      await db.insertInto('actors').values({
        id: actorId, account_id: `e2ee-sweep-acct-${label}-${suffix}`, kind: 'person',
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      } as never).execute()
    }
    await db.insertInto('greenfield_conversations').values({
      conversation_id: conversationId, kind: 'direct', subject: null, title: null, description: null,
      direct_key: null, created_by_actor_id: senderId, created_at: now, updated_at: now, last_message_at: now,
    } as never).execute()
    const insert = (envelopeId: string, expiresAt: Date | null) =>
      db.insertInto('e2ee_envelopes').values({
        envelope_id: envelopeId, conversation_id: conversationId,
        sender_actor_id: senderId, recipient_actor_id: recipientId,
        sender_device_id: 'device-1', content_type: 'message', ciphertext: 'dGVzdA==',
        ephemeral_public: null, target_envelope_id: null, disappearing_seconds: 300,
        created_at: now, delivered_at: null, read_at: now, expires_at: expiresAt,
      } as never).execute()
    await insert(expiredId, new Date(now.getTime() - 1000))
    await insert(liveId, new Date(now.getTime() + 3600_000))
    await insert(noExpiryId, null)

    const result = await runE2eeEnvelopeSweepPass(db, {now})
    expect(result.deleted).toBe(1)
    // Physical deletion: the row is gone, not soft-marked.
    const gone = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', expiredId).executeTakeFirst()
    expect(gone).toBeUndefined()
    const keptLive = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', liveId).executeTakeFirst()
    expect(keptLive).toBeDefined()
    const keptNoExpiry = await db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', noExpiryId).executeTakeFirst()
    expect(keptNoExpiry).toBeDefined()
    // Idempotent: a second pass with nothing newly expired deletes 0.
    expect((await runE2eeEnvelopeSweepPass(db, {now})).deleted).toBe(0)
  })
})
