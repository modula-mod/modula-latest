import {randomBytes, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import type {WorkerConfig} from '../src/config.js'
import {processOneJob} from '../src/jobs/runner.js'
import {runLiveSweepPass} from '../src/live/sweep.js'
import {handleLiveStarted} from '../src/notifications/live.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

type User = {accountId: string; actorId: string; handle: string}

describeLive('P1 LIVE worker: live.started fan-out and lifecycle sweep (live Postgres)', () => {
  let db: ModulaWorkerDb
  const seeded: User[] = []
  const streamIds: string[] = []

  async function seedUser(): Promise<User> {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 20)
    const user: User = {accountId: `live-acct-${suffix}`, actorId: `live-actor-${suffix}`, handle: `live${suffix}`.slice(0, 24)}
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: user.accountId, primary_handle: user.handle, status: 'active',
      is_test_account: false, created_at: now, updated_at: now,
    } as any).execute()
    await db.insertInto('actors').values({id: user.actorId, account_id: user.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    await db.insertInto('profiles').values({
      id: `live-profile-${suffix}`, actor_id: user.actorId, handle: user.handle, display_name: user.handle, kind: 'person', bio: '',
      avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
      focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
      featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as any).execute()
    seeded.push(user)
    return user
  }

  async function seedFollow(follower: User, followed: User) {
    const now = new Date()
    await db.insertInto('follows').values({
      id: `live-f-${follower.actorId}-${followed.actorId}`, follower_actor_id: follower.actorId, followed_actor_id: followed.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as any).onConflict(oc => oc.doNothing()).execute()
  }

  async function seedStream(host: User, status: 'scheduled' | 'live' | 'ended' | 'cancelled', overrides: {startedAt?: Date | null; scheduledFor?: Date | null} = {}): Promise<string> {
    const id = randomUUID()
    const now = new Date()
    await db.insertInto('live_streams').values({
      id, host_actor_id: host.actorId, title: 'Worker test live', status, audience: 'public',
      scheduled_for: overrides.scheduledFor ?? null,
      started_at: overrides.startedAt ?? (status === 'live' ? now : null),
      ended_at: status === 'ended' ? now : null,
      viewer_count: 0, peak_viewers: 0, chat_mode: 'open', recording_url: null, replay_reel_id: null,
      created_at: now, updated_at: now,
    } as any).execute()
    streamIds.push(id)
    return id
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
  })

  afterAll(async () => {
    if (!db) return
    for (const id of streamIds) {
      await db.deleteFrom('notifications').where('resource_id', '=', id).execute()
      await db.deleteFrom('live_streams').where('id', '=', id).execute()
    }
    for (const user of seeded) {
      await db.deleteFrom('follows').where('follower_actor_id', '=', user.actorId).execute()
      await db.deleteFrom('follows').where('followed_actor_id', '=', user.actorId).execute()
      await db.deleteFrom('blocks').where('blocker_actor_id', '=', user.actorId).execute()
      await db.deleteFrom('blocks').where('blocked_actor_id', '=', user.actorId).execute()
      // The push trigger wrote push_deliveries rows for notified followers;
      // they reference the actor, so they go before the actor row.
      await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', user.actorId).execute()
      await db.deleteFrom('push_device_tokens').where('actor_id', '=', user.actorId).execute()
      await db.deleteFrom('notification_preferences').where('actor_id', '=', user.actorId).execute()
      await db.deleteFrom('profiles').where('actor_id', '=', user.actorId).execute()
      await db.deleteFrom('actors').where('id', '=', user.actorId).execute()
      await db.deleteFrom('greenfield_accounts').where('account_id', '=', user.accountId).execute()
    }
    await db.destroy()
  })

  it('notifies followers when a host goes live, and the push trigger enqueues a live delivery', async () => {
    const host = await seedUser()
    const follower = await seedUser()
    const withDevice = await seedUser()
    const optedOut = await seedUser()
    const blocked = await seedUser()
    for (const f of [follower, withDevice, optedOut, blocked]) await seedFollow(f, host)
    // optedOut disabled live notifications; blocked blocked the host.
    await db.insertInto('notification_preferences').values({id: randomUUID(), actor_id: optedOut.actorId, live_enabled: false, in_app_enabled: true} as any).execute()
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: blocked.actorId, blocked_actor_id: host.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    } as any).execute()
    // withDevice has a registered device, so the trigger must enqueue a push.
    await db.insertInto('push_device_tokens').values({
      id: randomUUID(), account_id: withDevice.accountId, actor_id: withDevice.actorId, token: randomBytes(32).toString('hex'),
      platform: 'ios', environment: 'development', bundle_id: 'digital.modula.app.native',
      created_at: new Date(), updated_at: new Date(), last_seen_at: new Date(),
    } as any).execute()
    const streamId = await seedStream(host, 'live')
    const result = await handleLiveStarted(db, {streamId, hostActorId: host.actorId, title: 'Worker test live'})
    expect(result).toEqual({notified: 2, skipped: 2})
    const notes = await db.selectFrom('notifications').selectAll().where('resource_id', '=', streamId).orderBy('recipient_actor_id').execute()
    expect(notes.map(n => n.recipient_actor_id).sort()).toEqual([follower.actorId, withDevice.actorId].sort())
    expect(notes[0]).toMatchObject({type: 'live', category: 'social', resource_type: 'live-stream', deep_link: `modula://live/${streamId}`})
    expect(notes[0]!.body).toContain('is live:')
    expect(notes[0]!.dedupe_key).toBe(`live:${streamId}`)
    // The migration 080 trigger enqueued exactly one push delivery (the follower with a device).
    const deliveries = await db.selectFrom('push_deliveries').selectAll().where('notification_id', 'in', notes.map(n => n.id)).execute()
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({recipient_actor_id: withDevice.actorId, category: 'live'})
    // Idempotent: a retry converges without duplicates.
    const again = await handleLiveStarted(db, {streamId, hostActorId: host.actorId, title: 'Worker test live'})
    expect(again.notified).toBe(0)
    const notesAfter = await db.selectFrom('notifications').selectAll().where('resource_id', '=', streamId).execute()
    expect(notesAfter).toHaveLength(2)
  })

  it('does nothing for an ended stream', async () => {
    const host = await seedUser()
    const follower = await seedUser()
    await seedFollow(follower, host)
    const streamId = await seedStream(host, 'ended')
    expect(await handleLiveStarted(db, {streamId})).toEqual({notified: 0, skipped: 0})
    expect(await db.selectFrom('notifications').selectAll().where('resource_id', '=', streamId).execute()).toHaveLength(0)
  })

  it('ends over-long live streams and auto-cancels stale scheduled streams', async () => {
    const host = await seedUser()
    const host2 = await seedUser()
    const now = new Date()
    const overlong = await seedStream(host, 'live', {startedAt: new Date(now.getTime() - 5 * 60 * 60_000)})
    // A second live stream for the same host would violate the one-live-per-host
    // partial unique index, so the fresh live stream belongs to another host.
    const fresh = await seedStream(host2, 'live', {startedAt: new Date(now.getTime() - 60_000)})
    const staleScheduled = await seedStream(host, 'scheduled', {scheduledFor: new Date(now.getTime() - 60 * 60_000)})
    const soonScheduled = await seedStream(host, 'scheduled', {scheduledFor: new Date(now.getTime() + 60 * 60_000)})
    const result = await runLiveSweepPass(db, {maxDurationMinutes: 240, now})
    expect(result).toEqual({endedOverlong: 1, cancelledStaleScheduled: 1})
    const states = new Map(
      (await db.selectFrom('live_streams').select(['id', 'status']).where('id', 'in', [overlong, fresh, staleScheduled, soonScheduled]).execute())
        .map(row => [row.id, row.status]),
    )
    expect(states.get(overlong)).toBe('ended')
    expect(states.get(fresh)).toBe('live')
    expect(states.get(staleScheduled)).toBe('cancelled')
    expect(states.get(soonScheduled)).toBe('scheduled')
    // Idempotent: a second pass finds nothing left to do.
    expect(await runLiveSweepPass(db, {maxDurationMinutes: 240, now})).toEqual({endedOverlong: 0, cancelledStaleScheduled: 0})
  })

  it('accepts live.scheduled and live.ended jobs in the runner instead of dead-lettering them', async () => {
    // P1 review #371 blocker: the API enqueues live.scheduled on create and
    // live.ended on end, and the outbox drain creates jobs of those types --
    // but the runner only handled live.started, so both fell through to the
    // default case and dead-lettered as UNSUPPORTED_RECORD_TYPE. The runner
    // accepts them (no-op, like module.discovered / audit.checkpoint).
    const host = await seedUser()
    const streamId = await seedStream(host, 'scheduled')
    const prefix = `live-runner-${randomUUID().slice(0, 8)}-`
    const cfg = {workerId: `live-runner-${randomUUID().slice(0, 8)}`, leaseDurationMs: 60_000} as WorkerConfig
    const jobIds: string[] = []
    try {
      for (const jobType of ['live.scheduled', 'live.ended'] as const) {
        const id = `${prefix}${randomUUID().slice(0, 8)}`
        jobIds.push(id)
        const now = new Date()
        await db.insertInto('background_jobs').values({
          id, job_type: jobType,
          payload: {streamId, hostActorId: host.actorId, title: 'Worker test live'} as never,
          status: 'QUEUED', action: jobType, trace_id: id, priority: 100, available_at: now,
          attempt_count: 0, maximum_attempts: 5, timeout_ms: 30_000, created_at: now, updated_at: now,
        } as any).execute()
        await expect(processOneJob(db, cfg, {idPrefix: prefix})).resolves.toBe(true)
        const row = await db.selectFrom('background_jobs').select(['status', 'attempt_count']).where('id', '=', id).executeTakeFirstOrThrow()
        expect(row).toMatchObject({status: 'SUCCEEDED', attempt_count: 1})
        expect(await db.selectFrom('job_failures').select('id').where('job_id', '=', id).execute()).toHaveLength(0)
      }
    } finally {
      if (jobIds.length > 0) {
        await db.deleteFrom('job_failures').where('job_id', 'in', jobIds).execute()
        await db.deleteFrom('background_jobs').where('id', 'in', jobIds).execute()
      }
    }
  })
})
