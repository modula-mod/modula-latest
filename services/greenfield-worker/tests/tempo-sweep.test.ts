import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {runTempoSweep, TEMPO_WARNING_LEAD_MS} from '../src/messaging/tempo-sweep.js'

// Tempo Chat (migration 188): the worker pass mirrors the canonical API
// sweep — stamp the T-5-minute warning once, hard-delete at expiry.
describe('Tempo Chat sweep registration (no database needed)', () => {
  it('worker main runs the tempo sweep on an interval gate and config exposes it', async () => {
    const main = await readFile(join(process.cwd(), 'src/main.ts'), 'utf8')
    expect(main).toContain("import {runTempoSweep} from './messaging/tempo-sweep.js'")
    expect(main).toContain('lastTempoSweep')
    expect(main).toContain('config.tempoSweepIntervalMs')
    expect(main).toContain('await runTempoSweep(db)')
    const config = await readFile(join(process.cwd(), 'src/config.ts'), 'utf8')
    expect(config).toContain('MODULA_WORKER_TEMPO_SWEEP_INTERVAL_MS')
    expect(config).toContain('tempoSweepIntervalMs')
  })
})

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeDb = testDatabaseUrl ? describe : describe.skip

describeDb('Tempo Chat sweep pass (live Postgres)', () => {
  let db: ModulaWorkerDb

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl!)
    db = createDb(testDatabaseUrl!)
  }, 180_000)

  afterAll(async () => {
    await db?.destroy()
  })

  async function seedTempo(expiresAt: Date | null, kind: 'tempo' | 'direct' = 'tempo') {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 16)
    const now = new Date()
    const aId = `tempo-sweep-a-${suffix}`
    const bId = `tempo-sweep-b-${suffix}`
    for (const [actorId, label] of [[aId, 'a'], [bId, 'b']] as const) {
      await db.insertInto('greenfield_accounts').values({
        account_id: `tempo-sweep-acct-${label}-${suffix}`, primary_handle: `temposweep${label}${suffix}`.slice(0, 30),
        status: 'active', is_test_account: true, created_at: now, updated_at: now,
      } as never).execute()
      await db.insertInto('actors').values({
        id: actorId, account_id: `tempo-sweep-acct-${label}-${suffix}`, kind: 'person',
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      } as never).execute()
    }
    const conversationId = randomUUID()
    await db.insertInto('greenfield_conversations').values({
      conversation_id: conversationId, kind, subject: null, title: null, description: null,
      direct_key: null, created_by_actor_id: aId, created_at: now, updated_at: now, last_message_at: now,
      tempo_expires_at: kind === 'tempo' ? expiresAt : null,
    } as never).execute()
    await db.insertInto('greenfield_conversation_members').values([
      {conversation_id: conversationId, actor_id: aId, state: 'active', last_read_at: now, joined_at: now, updated_at: now},
      {conversation_id: conversationId, actor_id: bId, state: 'active', last_read_at: null, joined_at: now, updated_at: now},
    ] as never).execute()
    const messageId = randomUUID()
    await db.insertInto('greenfield_conversation_messages').values({
      message_id: messageId, conversation_id: conversationId, sender_actor_id: aId,
      subject: null, body: 'temporary', created_at: now,
    } as never).execute()
    return {conversationId, messageId, aId, bId, accountA: `tempo-sweep-acct-a-${suffix}`}
  }

  it('stamps the warning once inside the lead window and leaves the chat alive', async () => {
    const now = new Date()
    const {conversationId} = await seedTempo(new Date(now.getTime() + TEMPO_WARNING_LEAD_MS - 60_000))
    const first = await runTempoSweep(db, {now})
    expect(first.warned).toBeGreaterThanOrEqual(1)
    const row = await db.selectFrom('greenfield_conversations').select(['tempo_warning_sent_at', 'kind'])
      .where('conversation_id', '=', conversationId).executeTakeFirstOrThrow()
    expect(row.kind).toBe('tempo')
    expect(row.tempo_warning_sent_at).not.toBeNull()
    const second = await runTempoSweep(db, {now})
    expect(second.warned).toBe(0)
  })

  it('does not warn a chat still outside the lead window', async () => {
    const now = new Date()
    const {conversationId} = await seedTempo(new Date(now.getTime() + 3600_000))
    await runTempoSweep(db, {now})
    const row = await db.selectFrom('greenfield_conversations').select('tempo_warning_sent_at')
      .where('conversation_id', '=', conversationId).executeTakeFirstOrThrow()
    expect(row.tempo_warning_sent_at).toBeNull()
  })

  it('hard-deletes an expired tempo chat: conversation, messages, media bindings, members', async () => {
    const now = new Date()
    const {conversationId, messageId, accountA} = await seedTempo(new Date(now.getTime() - 1000))
    // A media binding on the message, as an in-chat photo would have.
    const attachmentId = randomUUID()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: accountA, kind: 'image',
      mime_type: 'image/png', original_filename: 'photo.png', byte_size: '1234', checksum: null,
      storage_key: null, storage_provider: 'local', status: 'ready', width: null, height: null,
      duration_seconds: null, page_count: null, thumbnail_key: null, preview_key: null, metadata: {},
      attached_at: now, created_at: now, updated_at: now,
    } as never).execute()
    await db.insertInto('greenfield_message_attachments')
      .values({message_id: messageId, attachment_id: attachmentId, position: 0, duration_ms: null, waveform: null, created_at: now} as never)
      .execute()
    expect(await db.selectFrom('greenfield_message_attachments').select('message_id').where('message_id', '=', messageId).execute()).toHaveLength(1)

    const result = await runTempoSweep(db, {now})
    expect(result.expired).toBeGreaterThanOrEqual(1)
    expect(await db.selectFrom('greenfield_conversations').select('conversation_id').where('conversation_id', '=', conversationId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_conversation_messages').select('message_id').where('conversation_id', '=', conversationId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_conversation_members').select('actor_id').where('conversation_id', '=', conversationId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_message_attachments').select('message_id').where('message_id', '=', messageId).execute()).toHaveLength(0)
    // Idempotent: a second pass deletes nothing more for this chat.
    const again = await runTempoSweep(db, {now})
    expect(again.expired).toBe(0)
  })

  it('never touches a kept (converted) conversation, however old its timer would be', async () => {
    const now = new Date()
    const {conversationId} = await seedTempo(null, 'direct')
    const result = await runTempoSweep(db, {now})
    expect(result).toEqual({warned: 0, expired: 0})
    const rows = await db.selectFrom('greenfield_conversations').select('conversation_id').where('conversation_id', '=', conversationId).execute()
    expect(rows).toHaveLength(1)
  })
})
