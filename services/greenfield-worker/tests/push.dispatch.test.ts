import {randomBytes, randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {handleNotificationCreate} from '../src/notifications/create.js'
import type {ApnsRequest, ApnsResponse, PushSender} from '../src/push/apns.js'
import type {WebPushSendRequest, WebPushSendResult} from '../src/push/webpush.js'
import {PUSH_MAX_ATTEMPTS, runPushPass} from '../src/push/dispatch.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

class FakeSender implements PushSender {
  sent: ApnsRequest[] = []
  constructor(public respond: (request: ApnsRequest) => ApnsResponse = () => ({status: 200})) {}
  async send(request: ApnsRequest) {
    this.sent.push(request)
    return this.respond(request)
  }
  close() {}
}

class FakeWebPushSender {
  sent: WebPushSendRequest[] = []
  constructor(public respond: (request: WebPushSendRequest) => WebPushSendResult = () => ({status: 201})) {}
  async send(request: WebPushSendRequest) {
    this.sent.push(request)
    return this.respond(request)
  }
  close() {}
}

describeLive('push dispatch (live Postgres)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID()
  const recipientAccount = `push-acct-${suffix}`
  const recipient = `push-actor-${suffix}`
  const senderAccount = `push-sender-acct-${suffix}`
  const sender = `push-sender-${suffix}`
  const goodToken = randomBytes(32).toString('hex')
  const deadToken = randomBytes(32).toString('hex')

  const adminSendId = randomUUID()

  async function insertAdminDelivery() {
    const id = randomUUID()
    await db.insertInto('push_deliveries').values({
      id, recipient_actor_id: recipient, category: 'system', actor_id: sender,
      title: 'Admin news', body: 'Hello from the admin', deep_link: 'modula://activity',
      thread_id: null, data: {adminSendId, source: 'admin-send'}, admin_send_id: adminSendId,
      status: 'queued', attempts: 0, next_attempt_at: new Date(), lease_expires_at: null, last_error: null, sent_count: 0,
      created_at: new Date(), updated_at: new Date(),
    } as any).execute()
    return id
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    // runPushPass claims globally; start from an empty queue in the test database.
    await db.deleteFrom('push_deliveries').execute()
    for (const [account, actor] of [[recipientAccount, recipient], [senderAccount, sender]] as const) {
      const now = new Date()
      await db.insertInto('greenfield_accounts').values({account_id: account, primary_handle: `h${randomUUID().replace(/-/g, '').slice(0, 20)}`, status: 'active', created_at: now, updated_at: now} as any).execute()
      await db.insertInto('actors').values({id: actor, account_id: account, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    }
    for (const token of [goodToken, deadToken]) {
      await db.insertInto('push_device_tokens').values({
        id: randomUUID(), account_id: recipientAccount, actor_id: recipient, token, platform: 'ios', environment: 'development',
        bundle_id: 'digital.modula.app.native', created_at: new Date(), updated_at: new Date(), last_seen_at: new Date(),
      } as any).execute()
    }
    await db.insertInto('push_admin_sends').values({
      id: adminSendId, sender_actor_id: sender, sender_account_id: senderAccount, sender_handle: 'admin',
      title: 'Admin news', body: 'Hello from the admin', deep_link: 'modula://activity',
      audience_type: 'all', audience: {type: 'all'}, audience_count: 1, enqueued_count: 1, skipped_count: 0,
      content_hash: 'a'.repeat(64), created_at: new Date(),
    } as any).execute()
  })

  afterAll(async () => {
    if (!db) return
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await db.deleteFrom('push_admin_sends').where('id', '=', adminSendId).execute()
    await db.deleteFrom('push_device_tokens').where('actor_id', '=', recipient).execute()
    await db.deleteFrom('push_notification_preferences').where('actor_id', '=', recipient).execute()
    await db.deleteFrom('notifications').where('recipient_actor_id', '=', recipient).execute()
    await db.deleteFrom('actors').where('id', 'in', [recipient, sender]).execute()
    await db.deleteFrom('greenfield_accounts').where('account_id', 'in', [recipientAccount, senderAccount]).execute()
    await db.destroy()
  })

  it('enqueues from in-app notifications, sends, and prunes invalid tokens', async () => {
    await handleNotificationCreate(db, {recipientActorId: recipient, actorId: sender, type: 'like', resourceType: 'post', resourceId: 'post-1'})
    const queued = await db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', recipient).execute()
    expect(queued).toHaveLength(1)
    expect(queued[0]!.category).toBe('likes')

    const apns = new FakeSender(request => request.token === deadToken ? {status: 410, reason: 'Unregistered'} : {status: 200})
    const result = await runPushPass(db, apns)
    expect(result).toMatchObject({sent: 1, prunedTokens: 1})
    const payload = apns.sent.find(s => s.token === goodToken)!.payload as any
    expect(payload.aps.badge).toBe(1)
    expect(payload.modula.deepLink).toBe('modula://post/post-1')
    const dead = await db.selectFrom('push_device_tokens').selectAll().where('token', '=', deadToken).executeTakeFirstOrThrow()
    expect(dead.disabled_at).not.toBeNull()
  })

  it('retries transient failures and dead-letters after max attempts', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await handleNotificationCreate(db, {recipientActorId: recipient, actorId: sender, type: 'mention', resourceType: 'post', resourceId: 'post-2'})
    const apns = new FakeSender(() => ({status: 503, reason: 'ServiceUnavailable'}))
    let clock = Date.now()
    for (let i = 0; i < PUSH_MAX_ATTEMPTS; i++) {
      await runPushPass(db, apns, {now: () => new Date(clock)})
      clock += 2 * 60 * 60_000
    }
    const row = await db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', recipient).executeTakeFirstOrThrow()
    expect(row.status).toBe('dead_letter')
    expect(row.attempts).toBe(PUSH_MAX_ATTEMPTS)
  })

  it('honours category toggles and defers during quiet hours', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await db.insertInto('push_notification_preferences').values({actor_id: recipient, mentions_enabled: false, quiet_hours_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59', timezone: 'UTC'} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({mentions_enabled: false, quiet_hours_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59', timezone: 'UTC'} as any)).execute()
    await handleNotificationCreate(db, {recipientActorId: recipient, actorId: sender, type: 'mention', resourceType: 'post', resourceId: 'post-3', dedupeKey: `m-${randomUUID()}`})
    await handleNotificationCreate(db, {recipientActorId: recipient, actorId: sender, type: 'follow', resourceType: 'profile', resourceId: 'x', dedupeKey: `f-${randomUUID()}`})
    const apns = new FakeSender()
    const result = await runPushPass(db, apns, {now: () => new Date('2030-01-10T12:00:00Z')})
    expect(result).toMatchObject({suppressed: 1, deferred: 1, sent: 0})
    expect(apns.sent).toHaveLength(0)
    const deferred = await db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', recipient).where('status', '=', 'queued').executeTakeFirstOrThrow()
    expect(deferred.attempts).toBe(0)
    expect(deferred.next_attempt_at.toISOString()).toBe('2030-01-10T23:59:00.000Z')
  })

  it('a stale pass cannot finish a delivery reclaimed by a newer pass', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    // Earlier tests leave quiet-hours preferences on this shared recipient;
    // clear them so this pass actually sends.
    await db.insertInto('push_notification_preferences').values({actor_id: recipient, quiet_hours_enabled: false} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({quiet_hours_enabled: false} as any)).execute()
    await handleNotificationCreate(db, {recipientActorId: recipient, actorId: sender, type: 'like', resourceType: 'post', resourceId: 'post-stale'})
    // Simulates the lease expiring mid-pass: while this pass is sending, a
    // newer pass reclaims the row, which bumps attempts (the claim token).
    class ReclaimingSender implements PushSender {
      async send(_request: ApnsRequest): Promise<ApnsResponse> {
        await db.updateTable('push_deliveries').set({attempts: sql`attempts + 1`} as any)
          .where('recipient_actor_id', '=', recipient).execute()
        return {status: 200}
      }
      close() {}
    }
    await runPushPass(db, new ReclaimingSender())
    const row = await db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', recipient).executeTakeFirstOrThrow()
    // The stale pass's finish() must not overwrite the new owner's claim.
    expect(row.status).toBe('sending')
    expect(row.attempts).toBe(2)
  })

  it('does nothing when APNs is not configured', async () => {
    expect((await runPushPass(db, null)).claimed).toBe(0)
  })

  async function createWebRecipient(withDevice: boolean) {
    const account = `web-acct-${randomUUID()}`
    const actor = `web-actor-${randomUUID()}`
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({account_id: account, primary_handle: `w${randomUUID().replace(/-/g, '').slice(0, 20)}`, status: 'active', created_at: now, updated_at: now} as any).execute()
    await db.insertInto('actors').values({id: actor, account_id: account, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`
    await db.insertInto('web_push_subscriptions').values({
      id: randomUUID(), account_id: account, actor_id: actor, endpoint,
      p256dh: Buffer.alloc(65).toString('base64url'), auth: Buffer.alloc(16).toString('base64url'),
      created_at: now, updated_at: now,
    } as any).execute()
    if (withDevice) {
      await db.insertInto('push_device_tokens').values({
        id: randomUUID(), account_id: account, actor_id: actor, token: randomBytes(32).toString('hex'), platform: 'ios', environment: 'development',
        bundle_id: 'digital.modula.app.native', created_at: now, updated_at: now, last_seen_at: now,
      } as any).execute()
    }
    return {account, actor, endpoint}
  }

  async function cleanupWebRecipient(rec: {account: string; actor: string}) {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', rec.actor).execute()
    await db.deleteFrom('notifications').where('recipient_actor_id', '=', rec.actor).execute()
    await db.deleteFrom('web_push_subscriptions').where('actor_id', '=', rec.actor).execute()
    await db.deleteFrom('push_device_tokens').where('actor_id', '=', rec.actor).execute()
    await db.deleteFrom('actors').where('id', '=', rec.actor).execute()
    await db.deleteFrom('greenfield_accounts').where('account_id', '=', rec.account).execute()
  }

  it('delivers to APNs and Web Push from one queue row', async () => {
    const rec = await createWebRecipient(true)
    try {
      await handleNotificationCreate(db, {recipientActorId: rec.actor, actorId: sender, type: 'like', resourceType: 'post', resourceId: 'post-web-1'})
      const apns = new FakeSender()
      const web = new FakeWebPushSender()
      const result = await runPushPass(db, apns, {webpush: web})
      expect(result).toMatchObject({sent: 1})
      expect(apns.sent).toHaveLength(1)
      expect(web.sent).toHaveLength(1)
      expect(web.sent[0]!.subscription.endpoint).toBe(rec.endpoint)
      const payload = web.sent[0]!.payload as any
      expect(payload.deepLink).toBe('modula://post/post-web-1')
      expect(payload.title).toBeTruthy()
      const sub = await db.selectFrom('web_push_subscriptions').selectAll().where('endpoint', '=', rec.endpoint).executeTakeFirstOrThrow()
      expect(sub.last_used_at).not.toBeNull()
    } finally {
      await cleanupWebRecipient(rec)
    }
  })

  it('delivers to Web Push when APNs is not configured', async () => {
    const rec = await createWebRecipient(false)
    try {
      await handleNotificationCreate(db, {recipientActorId: rec.actor, actorId: sender, type: 'like', resourceType: 'post', resourceId: 'post-web-2'})
      const web = new FakeWebPushSender()
      const result = await runPushPass(db, null, {webpush: web})
      expect(result).toMatchObject({sent: 1})
      expect(web.sent).toHaveLength(1)
    } finally {
      await cleanupWebRecipient(rec)
    }
  })

  it('disables gone web subscriptions instead of retrying them', async () => {
    const rec = await createWebRecipient(false)
    try {
      await handleNotificationCreate(db, {recipientActorId: rec.actor, actorId: sender, type: 'like', resourceType: 'post', resourceId: 'post-web-3'})
      const web = new FakeWebPushSender(() => ({status: 410, reason: 'Gone'}))
      const result = await runPushPass(db, null, {webpush: web})
      expect(result).toMatchObject({failed: 1, prunedSubscriptions: 1})
      const sub = await db.selectFrom('web_push_subscriptions').selectAll().where('endpoint', '=', rec.endpoint).executeTakeFirstOrThrow()
      expect(sub.disabled_at).not.toBeNull()
      expect(sub.disabled_reason).toBe('subscription gone')
    } finally {
      await cleanupWebRecipient(rec)
    }
  })

  it('suppresses care muted after enqueue on the worker connection', async () => {
    const worker = process.env.MODULA_TEST_WORKER_DATABASE_URL
      ? createDb(process.env.MODULA_TEST_WORKER_DATABASE_URL) : db
    const id = randomUUID()
    try {
      await sql`INSERT INTO push_deliveries
        (id, recipient_actor_id, category, title, body, data, status, next_attempt_at, created_at, updated_at)
        VALUES (${id}, ${recipient}, 'moliboo_care', 'Care', 'Check in', '{}', 'queued', NOW(), NOW(), NOW())`.execute(db)
      await sql`INSERT INTO greenfield_moliboo_presence_state (account_id, quiet_started_at, quiet_until)
        VALUES (${recipientAccount}, NOW(), NOW() + INTERVAL '1 hour')`.execute(db)
      const apns = new FakeSender()
      await runPushPass(worker, apns)
      const delivery = await db.selectFrom('push_deliveries').select(['status', 'last_error'])
        .where('id', '=', id).executeTakeFirstOrThrow()
      expect(delivery).toEqual({status: 'suppressed', last_error: 'care paused'})
      expect(apns.sent).toHaveLength(0)
    } finally {
      if (worker !== db) await worker.destroy()
      await sql`DELETE FROM greenfield_moliboo_presence_state WHERE account_id = ${recipientAccount}`.execute(db)
      await db.deleteFrom('push_deliveries').where('id', '=', id).execute()
    }
  })

  it('sends an admin-sent row through runPushPass', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await db.insertInto('push_notification_preferences').values({actor_id: recipient, push_enabled: true, quiet_hours_enabled: false} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({push_enabled: true, quiet_hours_enabled: false, mentions_enabled: true} as any)).execute()
    const deliveryId = await insertAdminDelivery()
    const apns = new FakeSender()
    const result = await runPushPass(db, apns)
    expect(result).toMatchObject({sent: 1})
    expect(apns.sent).toHaveLength(1)
    const payload = apns.sent[0]!.payload as any
    expect(payload.aps.alert.title).toBe('Admin news')
    expect(payload.modula.deepLink).toBe('modula://activity')
    const row = await db.selectFrom('push_deliveries').selectAll().where('id', '=', deliveryId).executeTakeFirstOrThrow()
    expect(row.status).toBe('sent')
    expect(row.sent_count).toBe(1)
    expect(row.admin_send_id).toBe(adminSendId)
  })

  it('suppresses an admin-sent row for a push-disabled recipient', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await db.insertInto('push_notification_preferences').values({actor_id: recipient, push_enabled: false} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({push_enabled: false} as any)).execute()
    const deliveryId = await insertAdminDelivery()
    const apns = new FakeSender()
    const result = await runPushPass(db, apns)
    expect(result).toMatchObject({suppressed: 1, sent: 0})
    expect(apns.sent).toHaveLength(0)
    const row = await db.selectFrom('push_deliveries').selectAll().where('id', '=', deliveryId).executeTakeFirstOrThrow()
    expect(row.status).toBe('suppressed')
    expect(row.last_error).toBe('disabled by preferences')
  })

  it('defers an admin-sent row during quiet hours', async () => {
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', recipient).execute()
    await db.insertInto('push_notification_preferences').values({actor_id: recipient, push_enabled: true, quiet_hours_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59', timezone: 'UTC'} as any)
      .onConflict(oc => oc.column('actor_id').doUpdateSet({push_enabled: true, quiet_hours_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59', timezone: 'UTC'} as any)).execute()
    const deliveryId = await insertAdminDelivery()
    const apns = new FakeSender()
    const result = await runPushPass(db, apns, {now: () => new Date('2030-01-10T12:00:00Z')})
    expect(result).toMatchObject({deferred: 1, sent: 0})
    expect(apns.sent).toHaveLength(0)
    const row = await db.selectFrom('push_deliveries').selectAll().where('id', '=', deliveryId).executeTakeFirstOrThrow()
    expect(row.status).toBe('queued')
    expect(row.attempts).toBe(0)
    expect(row.next_attempt_at.toISOString()).toBe('2030-01-10T23:59:00.000Z')
  })
})
