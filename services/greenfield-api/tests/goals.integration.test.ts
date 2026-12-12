import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {runGoalRetentionSweeps} from '../src/domains/goals/sweeps.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Goals domain (migration 175) — DESIGN ~/workspace/modula-goals/
 * DESIGN.md §8 adversarial list, executed on disposable Postgres:
 * cross-account denial, percent never client-settable, double
 * completion impossible, idempotent replay, streaks across timezone day
 * boundaries, optimistic concurrency, caps, tombstones, and
 * celebration-marker separation (item 10, the S4 fact check, lands
 * with tracker step 3).
 */
describeIfDb('GreenField goals domain (migration 175)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-goals-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4041'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('create + progress: server-derived percent, idempotent replay, payload-identity conflict', async () => {
    const owner = await createVerifiedUser(`ga${runSuffix}`.slice(0, 20), 'Goal Owner')
    const key = `goal-create-${runSuffix}`
    const payload = {idempotencyKey: key, title: 'Run 100 km', unit: 'km', targetAmount: 100}
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', payload)
    expect(created.statusCode, created.body).toBe(201)
    const goal = created.json().data.goal
    expect(goal).toMatchObject({
      title: 'Run 100 km', unit: 'km', targetAmount: 100, currentAmount: 0,
      progressPercent: 0, progressUpdatedAt: null, status: 'active', completedAt: null,
      streakCurrentDays: 0, progressDays: 0, streakLongestDays: 0, version: 1,
    })
    expect(goal.id).toMatch(/^goal_/)

    const replay = await authed(owner.accessToken, 'POST', '/v1/me/goals', payload)
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().data.goal.id).toBe(goal.id)
    const mismatched = await authed(owner.accessToken, 'POST', '/v1/me/goals', {...payload, targetAmount: 50})
    expect(mismatched.statusCode).toBe(409)

    const entryKey = `entry-1-${runSuffix}`
    const progressed = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`,
      {amountDelta: 16, note: 'Morning run', idempotencyKey: entryKey})
    expect(progressed.statusCode, progressed.body).toBe(201)
    expect(progressed.json().data.created).toBe(true)
    expect(progressed.json().data.goal).toMatchObject({currentAmount: 16, progressPercent: 16, version: 2})
    expect(progressed.json().data.goal.progressUpdatedAt).not.toBeNull()
    expect(progressed.json().data.goal.streakCurrentDays).toBe(1)

    // Idempotent replay of the same entry never double-counts.
    const entryReplay = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`,
      {amountDelta: 16, note: 'Morning run', idempotencyKey: entryKey})
    expect(entryReplay.statusCode, entryReplay.body).toBe(200)
    expect(entryReplay.json().data.created).toBe(false)
    expect(entryReplay.json().data.goal.currentAmount).toBe(16)
    const entries = await db.selectFrom('greenfield_goal_progress_entries').selectAll()
      .where('goal_id', '=', goal.id).execute()
    expect(entries).toHaveLength(1)

    // A negative correction lowers the sum; the percent follows the sum.
    const corrected = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: -6})
    expect(corrected.statusCode, corrected.body).toBe(201)
    expect(corrected.json().data.goal).toMatchObject({currentAmount: 10, progressPercent: 10})
  })

  it('cross-account denial: every route returns NOT_FOUND and the goal is untouched; acting-as is ignored', async () => {
    const owner = await createVerifiedUser(`gb${runSuffix}`.slice(0, 20), 'Goal A')
    const outsider = await createVerifiedUser(`gc${runSuffix}`.slice(0, 20), 'Goal B')
    // Even carrying an X-Acting-Actor header for another identity, the
    // goal lands on the caller's personal actor (v1 ignores acting-as).
    const created = await app.inject({method: 'POST', url: '/v1/me/goals',
      headers: {authorization: `Bearer ${owner.accessToken}`, 'x-acting-actor': outsider.actorId},
      payload: {title: 'Private goal', targetAmount: 5}})
    expect(created.statusCode, created.body).toBe(201)
    const goal = created.json().data.goal

    expect((await authed(outsider.accessToken, 'GET', `/v1/me/goals/${goal.id}`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'PATCH', `/v1/me/goals/${goal.id}`, {expectedVersion: 1, title: 'Hijack'})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 5})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/me/goals/${goal.id}/archive`, {expectedVersion: 1})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'DELETE', `/v1/me/goals/${goal.id}?expectedVersion=1`)).statusCode).toBe(404)
    const outsiderList = await authed(outsider.accessToken, 'GET', '/v1/me/goals?status=all')
    expect(outsiderList.json().data.items.map((item: any) => item.id)).not.toContain(goal.id)

    const after = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(after.statusCode).toBe(200)
    expect(after.json().data.goal).toMatchObject({title: 'Private goal', version: 1, currentAmount: 0, status: 'active'})
  })

  it('percent is never client-settable: smuggled fact fields are rejected on every write', async () => {
    const owner = await createVerifiedUser(`gd${runSuffix}`.slice(0, 20), 'Goal Fence')
    for (const field of ['progressPercent', 'currentAmount', 'status', 'completedAt', 'streakCurrentDays', 'progressDays', 'streakLongestDays']) {
      const res = await authed(owner.accessToken, 'POST', '/v1/me/goals',
        {title: 'Fenced', targetAmount: 10, [field]: field === 'status' ? 'completed' : 100})
      expect(res.statusCode, `${field}: ${res.body}`).toBe(400)
      expect(res.json().error.code).toBe('VALIDATION_FAILED')
    }
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Fenced', targetAmount: 10})
    const goal = created.json().data.goal
    const patch = await authed(owner.accessToken, 'PATCH', `/v1/me/goals/${goal.id}`,
      {expectedVersion: 1, progressPercent: 100})
    expect(patch.statusCode).toBe(400)
    const recordedAt = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`,
      {amountDelta: 1, recordedAt: '2020-01-01T00:00:00.000Z'})
    expect(recordedAt.statusCode).toBe(400)
    const after = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(after.json().data.goal).toMatchObject({currentAmount: 0, progressPercent: 0, status: 'active', completedAt: null})
  })

  it('completion is exactly once: concurrent crossing, sequential progress, corrections and replay', async () => {
    const owner = await createVerifiedUser(`ge${runSuffix}`.slice(0, 20), 'Goal Finisher')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Binary', targetAmount: 1, unit: 'times'})
    const goal = created.json().data.goal

    // Two concurrent progress calls, each sufficient to cross the target.
    const [first, second] = await Promise.all([
      authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1, idempotencyKey: `race-a-${runSuffix}`}),
      authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1, idempotencyKey: `race-b-${runSuffix}`}),
    ])
    const statuses = [first.statusCode, second.statusCode].sort()
    expect(statuses[0]).toBe(201)
    expect(statuses[1]).toBe(409)
    const winner = first.statusCode === 201 ? first : second
    const winnerKey = first.statusCode === 201 ? `race-a-${runSuffix}` : `race-b-${runSuffix}`
    expect(winner.json().data.goal.status).toBe('completed')
    const completedAt = winner.json().data.goal.completedAt
    expect(completedAt).not.toBeNull()
    const entries = await db.selectFrom('greenfield_goal_progress_entries').selectAll()
      .where('goal_id', '=', goal.id).execute()
    expect(entries).toHaveLength(1)

    // Sequential progress on a completed goal is a CONFLICT, and a
    // correction can never un-complete it.
    const after = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1})
    expect(after.statusCode).toBe(409)
    const correction = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: -1})
    expect(correction.statusCode).toBe(409)

    // Replaying the completing entry returns the completed goal,
    // created:false, with completedAt untouched.
    const replay = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`,
      {amountDelta: 1, idempotencyKey: winnerKey})
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().data.created).toBe(false)
    expect(replay.json().data.goal.completedAt).toBe(completedAt)

    const completedList = await authed(owner.accessToken, 'GET', '/v1/me/goals?status=completed')
    expect(completedList.json().data.items.map((item: any) => item.id)).toContain(goal.id)
    const final = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(final.json().data.goal).toMatchObject({status: 'completed', completedAt, currentAmount: 1, progressPercent: 100})
  })

  it('concurrent same-key progress records exactly one entry', async () => {
    const owner = await createVerifiedUser(`gf${runSuffix}`.slice(0, 20), 'Goal Racer')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Race', targetAmount: 100})
    const goal = created.json().data.goal
    const payload = {amountDelta: 5, idempotencyKey: `same-key-${runSuffix}`}
    const [a, b] = await Promise.all([
      authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, payload),
      authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, payload),
    ])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201])
    const entries = await db.selectFrom('greenfield_goal_progress_entries').selectAll()
      .where('goal_id', '=', goal.id).execute()
    expect(entries).toHaveLength(1)
    const after = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(after.json().data.goal.currentAmount).toBe(5)
  })

  it('streaks derive from local days in the push-preferences timezone, with UTC fallback', async () => {
    const owner = await createVerifiedUser(`gg${runSuffix}`.slice(0, 20), 'Goal Streaker')
    await db.insertInto('push_notification_preferences').values({
      actor_id: owner.actorId, timezone: 'Europe/Bucharest',
    } as any).execute()
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Daily', targetAmount: 1000})
    const goal = created.json().data.goal
    const entryIds: string[] = []
    for (let i = 0; i < 3; i++) {
      const res = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1})
      expect(res.statusCode, res.body).toBe(201)
      entryIds.push(res.json().data.entry.id)
    }
    const now = new Date()
    const utcDay = (offset: number, hh: number, mm: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset, hh, mm))
    // 22:30 UTC yesterday = 00:30 Bucharest today; 01:30 UTC today =
    // 03:30 Bucharest today. Two UTC days, ONE local day -> streak 1.
    await setEntryTime(entryIds[0]!, utcDay(-1, 22, 30))
    await setEntryTime(entryIds[1]!, utcDay(0, 1, 30))
    await setEntryTime(entryIds[2]!, utcDay(-3, 10, 0))
    let res = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(res.json().data.goal.streakCurrentDays, res.body).toBe(1)
    // The same instants read in UTC are two consecutive days -> streak 2.
    // A zone change re-derives from instants; no stored dates go stale.
    await db.updateTable('push_notification_preferences').set({timezone: 'UTC'})
      .where('actor_id', '=', owner.actorId).execute()
    res = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(res.json().data.goal.streakCurrentDays).toBe(2)
    // Back in Bucharest, a local-yesterday entry extends the run to 2.
    await db.updateTable('push_notification_preferences').set({timezone: 'Europe/Bucharest'})
      .where('actor_id', '=', owner.actorId).execute()
    await setEntryTime(entryIds[2]!, utcDay(-1, 10, 0))
    res = await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)
    expect(res.json().data.goal.streakCurrentDays).toBe(2)

    // Grace: last progress local yesterday keeps the streak alive;
    // four days ago, it is dead.
    const grace = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Grace', targetAmount: 100})
    const graceEntry = await authed(owner.accessToken, 'POST', `/v1/me/goals/${grace.json().data.goal.id}/progress`, {amountDelta: 1})
    await setEntryTime(graceEntry.json().data.entry.id, utcDay(-1, 10, 0))
    const graceGet = await authed(owner.accessToken, 'GET', `/v1/me/goals/${grace.json().data.goal.id}`)
    expect(graceGet.json().data.goal.streakCurrentDays).toBe(1)
    const dead = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Dead', targetAmount: 100})
    const deadEntry = await authed(owner.accessToken, 'POST', `/v1/me/goals/${dead.json().data.goal.id}/progress`, {amountDelta: 1})
    await setEntryTime(deadEntry.json().data.entry.id, utcDay(-4, 10, 0))
    const deadGet = await authed(owner.accessToken, 'GET', `/v1/me/goals/${dead.json().data.goal.id}`)
    expect(deadGet.json().data.goal.streakCurrentDays).toBe(0)
    // Find 58: the miss ends the current streak, it does not erase the
    // history that was actually recorded.
    expect(deadGet.json().data.goal.progressDays).toBe(1)
    expect(deadGet.json().data.goal.streakLongestDays).toBe(1)

    // No preferences row at all: UTC applies.
    const plain = await createVerifiedUser(`gh${runSuffix}`.slice(0, 20), 'Goal Plain')
    await db.deleteFrom('push_notification_preferences').where('actor_id', '=', plain.actorId).execute()
    const plainGoal = await authed(plain.accessToken, 'POST', '/v1/me/goals', {title: 'UTC', targetAmount: 100})
    const plainGoalId = plainGoal.json().data.goal.id
    const p1 = await authed(plain.accessToken, 'POST', `/v1/me/goals/${plainGoalId}/progress`, {amountDelta: 1})
    const p2 = await authed(plain.accessToken, 'POST', `/v1/me/goals/${plainGoalId}/progress`, {amountDelta: 1})
    await setEntryTime(p1.json().data.entry.id, utcDay(-1, 12, 0))
    await setEntryTime(p2.json().data.entry.id, utcDay(0, 12, 0))
    const plainGet = await authed(plain.accessToken, 'GET', `/v1/me/goals/${plainGoalId}`)
    expect(plainGet.json().data.goal.streakCurrentDays).toBe(2)
  })

  it('optimistic concurrency: stale versions conflict, and progress bumps the version', async () => {
    const owner = await createVerifiedUser(`gi${runSuffix}`.slice(0, 20), 'Goal Versions')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals',
      {title: 'Versioned', targetAmount: 10, deadlineAt: '2030-01-01T00:00:00.000Z'})
    const goal = created.json().data.goal
    expect(goal.deadlineAt).toBe('2030-01-01T00:00:00.000Z')
    const stale = await authed(owner.accessToken, 'PATCH', `/v1/me/goals/${goal.id}`, {expectedVersion: 9, title: 'Nope'})
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.details.goal.version).toBe(1)
    const updated = await authed(owner.accessToken, 'PATCH', `/v1/me/goals/${goal.id}`,
      {expectedVersion: 1, title: 'Renamed', deadlineAt: null})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.goal).toMatchObject({title: 'Renamed', deadlineAt: null, version: 2})
    // Progress is a mutation of derived state: it bumps the version, so
    // a PATCH holding the pre-progress version now conflicts.
    await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1})
    const afterProgress = await authed(owner.accessToken, 'PATCH', `/v1/me/goals/${goal.id}`,
      {expectedVersion: 2, title: 'Too late'})
    expect(afterProgress.statusCode).toBe(409)
    const staleArchive = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/archive`, {expectedVersion: 2})
    expect(staleArchive.statusCode).toBe(409)
    const archived = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/archive`, {expectedVersion: 3})
    expect(archived.statusCode, archived.body).toBe(200)
    expect(archived.json().data.goal).toMatchObject({status: 'archived', version: 4})
    const progressOnArchived = await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1})
    expect(progressOnArchived.statusCode).toBe(409)
    const archivedList = await authed(owner.accessToken, 'GET', '/v1/me/goals?status=archived')
    expect(archivedList.json().data.items.map((item: any) => item.id)).toContain(goal.id)
    const defaultList = await authed(owner.accessToken, 'GET', '/v1/me/goals')
    expect(defaultList.json().data.items.map((item: any) => item.id)).not.toContain(goal.id)
  })

  it('caps and validation: 101st goal conflicts, bad amounts and unauthenticated calls fail', async () => {
    const owner = await createVerifiedUser(`gj${runSuffix}`.slice(0, 20), 'Goal Capped')
    const now = new Date()
    await db.insertInto('greenfield_goals').values(Array.from({length: 100}, () => ({
      goal_id: `goal_${randomUUID()}`, owner_actor_id: owner.actorId, idempotency_key: null,
      title: 'Cap filler', unit: 'times', target_amount: '10', deadline_at: null,
      status: 'active' as const, completed_at: null, created_at: now, updated_at: now,
      deleted_at: null, version: 1,
    }))).execute()
    const over = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'One too many', targetAmount: 1})
    expect(over.statusCode, over.body).toBe(409)
    expect(over.json().error.message).toMatch(/cap/i)

    const fresh = await createVerifiedUser(`gk${runSuffix}`.slice(0, 20), 'Goal Valid')
    expect((await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'Zero', targetAmount: 0})).statusCode).toBe(400)
    expect((await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'Three dp', targetAmount: 1.005})).statusCode).toBe(400)
    expect((await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'x'.repeat(121), targetAmount: 1})).statusCode).toBe(400)
    expect((await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'Unit', unit: 'u'.repeat(25), targetAmount: 1})).statusCode).toBe(400)
    const goal = (await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'Ok', targetAmount: 10})).json().data.goal
    expect((await authed(fresh.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 0})).statusCode).toBe(400)
    expect((await authed(fresh.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 1, note: 'n'.repeat(281)})).statusCode).toBe(400)
    const unauthenticated = await app.inject({method: 'GET', url: '/v1/me/goals'})
    expect(unauthenticated.statusCode).toBe(401)

    // Entries-per-goal cap (DESIGN §3.3): recording beyond 10,000
    // entries conflicts instead of growing read cost without bound.
    const capped = (await authed(fresh.accessToken, 'POST', '/v1/me/goals', {title: 'Many entries', targetAmount: 100000})).json().data.goal
    await sql`INSERT INTO greenfield_goal_progress_entries (entry_id, goal_id, amount_delta, recorded_at)
      SELECT 'gpe_' || gen_random_uuid(), ${capped.id}, 1, NOW() FROM generate_series(1, 10000)`.execute(db)
    const beyond = await authed(fresh.accessToken, 'POST', `/v1/me/goals/${capped.id}/progress`, {amountDelta: 1})
    expect(beyond.statusCode, beyond.body).toBe(409)
    expect(beyond.json().error.message).toMatch(/cap/i)
  })

  it('tombstones: delete hides the goal everywhere, the 30-day sweep purges it, nothing expires by age', async () => {
    const owner = await createVerifiedUser(`gl${runSuffix}`.slice(0, 20), 'Goal Tombstone')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Doomed', targetAmount: 10})
    const goal = created.json().data.goal
    await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 3})
    const staleDelete = await authed(owner.accessToken, 'DELETE', `/v1/me/goals/${goal.id}?expectedVersion=1`)
    expect(staleDelete.statusCode).toBe(409)
    const removed = await authed(owner.accessToken, 'DELETE', `/v1/me/goals/${goal.id}?expectedVersion=2`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect((await authed(owner.accessToken, 'GET', `/v1/me/goals/${goal.id}`)).statusCode).toBe(404)
    const all = await authed(owner.accessToken, 'GET', '/v1/me/goals?status=all')
    expect(all.json().data.items.map((item: any) => item.id)).not.toContain(goal.id)
    const tombstone = await db.selectFrom('greenfield_goals').selectAll().where('goal_id', '=', goal.id).executeTakeFirstOrThrow()
    expect(tombstone.deleted_at).not.toBeNull()

    // An archived-but-live goal aged 200 days is NOT expiry-swept.
    const kept = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Marathon', targetAmount: 42})
    const keptId = kept.json().data.goal.id
    await authed(owner.accessToken, 'POST', `/v1/me/goals/${keptId}/archive`, {expectedVersion: 1})
    const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000)
    await db.updateTable('greenfield_goals').set({updated_at: longAgo}).where('goal_id', '=', keptId).execute()
    // Age the tombstone past the 30-day purge horizon and sweep.
    await db.updateTable('greenfield_goals')
      .set({deleted_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)}).where('goal_id', '=', goal.id).execute()
    const result = await runGoalRetentionSweeps(db)
    expect(result.purgedGoals).toBeGreaterThanOrEqual(1)
    expect(await db.selectFrom('greenfield_goals').selectAll().where('goal_id', '=', goal.id).executeTakeFirst()).toBeUndefined()
    expect(await db.selectFrom('greenfield_goal_progress_entries').selectAll().where('goal_id', '=', goal.id).execute()).toHaveLength(0)
    const keptAfter = await authed(owner.accessToken, 'GET', `/v1/me/goals/${keptId}`)
    expect(keptAfter.statusCode).toBe(200)
    expect(keptAfter.json().data.goal.status).toBe('archived')
  })

  it('celebration-marker separation: completion writes no moliboo event, and a forged marker creates no fact', async () => {
    const owner = await createVerifiedUser(`gm${runSuffix}`.slice(0, 20), 'Goal Celebrant')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Finish me', targetAmount: 2})
    const goal = created.json().data.goal
    await authed(owner.accessToken, 'POST', `/v1/me/goals/${goal.id}/progress`, {amountDelta: 2})
    const events = await db.selectFrom('greenfield_moliboo_events').selectAll()
      .where('account_id', '=', owner.accountId).execute()
    expect(events).toHaveLength(0)

    // A client-forged celebration marker for an INCOMPLETE goal (the
    // #421 endpoint is client-writable within its fence) must not
    // create a completion fact anywhere: the goals read is the truth.
    const open = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: 'Still open', targetAmount: 9})
    const openId = open.json().data.goal.id
    await db.insertInto('greenfield_moliboo_events').values({
      event_id: randomUUID(), account_id: owner.accountId,
      event_type: 'celebration:goal-completed', character_id: null,
      detail: sql`${JSON.stringify({goalId: openId})}::jsonb`,
      idempotency_key: `celebration:goal-completed:${openId}`, occurred_at: new Date(),
    }).execute()
    const read = await authed(owner.accessToken, 'GET', `/v1/me/goals/${openId}`)
    expect(read.json().data.goal).toMatchObject({status: 'active', completedAt: null})
    const completedList = await authed(owner.accessToken, 'GET', '/v1/me/goals?status=completed')
    expect(completedList.json().data.items.map((item: any) => item.id)).not.toContain(openId)
    expect(completedList.json().data.items.map((item: any) => item.id)).toContain(goal.id)
  })

  it('list pagination walks every goal exactly once', async () => {
    const owner = await createVerifiedUser(`gn${runSuffix}`.slice(0, 20), 'Goal Pager')
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const created = await authed(owner.accessToken, 'POST', '/v1/me/goals', {title: `Page ${i}`, targetAmount: 10})
      expect(created.statusCode, created.body).toBe(201)
      ids.push(created.json().data.goal.id)
    }
    const page1 = await authed(owner.accessToken, 'GET', '/v1/me/goals?limit=2')
    expect(page1.json().data.items).toHaveLength(2)
    expect(page1.json().data.hasMore).toBe(true)
    const page2 = await authed(owner.accessToken, 'GET',
      `/v1/me/goals?limit=2&cursor=${encodeURIComponent(page1.json().data.nextCursor)}`)
    expect(page2.json().data.items).toHaveLength(1)
    const seen = [...page1.json().data.items, ...page2.json().data.items].map((item: any) => item.id)
    expect(new Set(seen)).toEqual(new Set(ids))
  })

  async function setEntryTime(entryId: string, recordedAt: Date) {
    await db.updateTable('greenfield_goal_progress_entries').set({recorded_at: recordedAt})
      .where('entry_id', '=', entryId).execute()
  }

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = account.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken, handle}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
