import {randomUUID} from 'node:crypto'
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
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
    expect(main).toContain('runE2eeEnvelopeSweepPass(db, {mediaRoot: config.mediaRoot})')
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
    expect(result.deleted).toBeGreaterThanOrEqual(1)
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
  it('deletes bound blob bytes and rows when the envelope expires or is already gone, and keeps live blobs', async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), 'modula-e2ee-sweep-'))
    try {
      await mkdir(join(mediaRoot, 'attachments'))
      const now = new Date()
      const suffix = randomUUID().replace(/-/g, '').slice(0, 16)
      const conversationId = randomUUID()
      const senderId = `e2ee-blob-sender-${suffix}`
      const recipientId = `e2ee-blob-recipient-${suffix}`
      const accountId = `e2ee-blob-acct-sender-${suffix}`
      for (const [actorId, label] of [[senderId, 'sender'], [recipientId, 'recipient']] as const) {
        await db.insertInto('greenfield_accounts').values({
          account_id: `e2ee-blob-acct-${label}-${suffix}`, primary_handle: `e2eeblob${label}${suffix}`.slice(0, 30),
          status: 'active', is_test_account: true, created_at: now, updated_at: now,
        } as never).execute()
        await db.insertInto('actors').values({
          id: actorId, account_id: `e2ee-blob-acct-${label}-${suffix}`, kind: 'person',
          created_at: now, updated_at: now, deleted_at: null, version: 1,
        } as never).execute()
      }
      await db.insertInto('greenfield_conversations').values({
        conversation_id: conversationId, kind: 'direct', subject: null, title: null, description: null,
        direct_key: null, created_by_actor_id: senderId, created_at: now, updated_at: now, last_message_at: now,
      } as never).execute()
      const expiredId = randomUUID()
      const liveId = randomUUID()
      const goneId = randomUUID()
      const insertEnvelope = (envelopeId: string, expiresAt: Date | null) =>
        db.insertInto('e2ee_envelopes').values({
          envelope_id: envelopeId, conversation_id: conversationId,
          sender_actor_id: senderId, recipient_actor_id: recipientId,
          sender_device_id: 'device-1', content_type: 'message', ciphertext: 'dGVzdA==',
          ephemeral_public: null, target_envelope_id: null, disappearing_seconds: 300,
          created_at: now, delivered_at: null, read_at: now, expires_at: expiresAt,
        } as never).execute()
      await insertEnvelope(expiredId, new Date(now.getTime() - 1000))
      await insertEnvelope(liveId, null)
      const seedBlob = async (envelopeId: string) => {
        const attachmentId = randomUUID()
        const storageKey = `${attachmentId}.bin`
        await db.insertInto('attachments').values({
          attachment_id: attachmentId, owner_account_id: accountId, kind: 'unknown',
          mime_type: 'application/octet-stream', original_filename: 'blob.bin', byte_size: '8',
          checksum: null, storage_key: storageKey, storage_provider: 'filesystem', status: 'ready',
          width: null, height: null, duration_seconds: null, page_count: null,
          thumbnail_key: null, preview_key: null,
          metadata: {e2eeAttachment: {v: 1, conversationId, envelopeId, position: 0}},
          attached_at: now, created_at: now, updated_at: now,
        } as never).execute()
        await writeFile(join(mediaRoot, 'attachments', storageKey), 'fixture\n')
        return {attachmentId, storageKey}
      }
      const expiredBlob = await seedBlob(expiredId)
      const liveBlob = await seedBlob(liveId)
      // Delete-for-everyone removed this envelope before the pass ran.
      const goneBlob = await seedBlob(goneId)

      const result = await runE2eeEnvelopeSweepPass(db, {now, mediaRoot})
      expect(result.deleted).toBeGreaterThanOrEqual(1)
      expect(result.deletedBlobs).toBeGreaterThanOrEqual(2)
      for (const blob of [expiredBlob, goneBlob]) {
        expect(await db.selectFrom('attachments').select('attachment_id').where('attachment_id', '=', blob.attachmentId).executeTakeFirst()).toBeUndefined()
        await expect(access(join(mediaRoot, 'attachments', blob.storageKey))).rejects.toThrow()
      }
      expect(await db.selectFrom('attachments').select('attachment_id').where('attachment_id', '=', liveBlob.attachmentId).executeTakeFirst()).toBeDefined()
      await expect(access(join(mediaRoot, 'attachments', liveBlob.storageKey))).resolves.toBeUndefined()
      expect(await runE2eeEnvelopeSweepPass(db, {now, mediaRoot})).toEqual({deleted: 0, deletedBlobs: 0})
    } finally {
      await rm(mediaRoot, {recursive: true, force: true})
    }
  })

})
