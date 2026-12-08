// Quiet Hours unification (flaw-hunt H10 / no-fakes D-D1): the
// push-preferences store is canonical. Both preference endpoints read and
// write the same window, and migration 162 applies the recorded rule —
// prefer the push store where its row was ever explicitly written
// (version > 1), else copy the notification-preferences window into it,
// then clear the old column.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {listMigrationFiles, migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

describeIf('quiet hours canonical store (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let alice: {accountId: string; actorId: string; accessToken: string}

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4031'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4031'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    const suffix = Date.now().toString(36)
    alice = await createVerifiedUser(`qh${suffix}`.slice(0, 20), 'Quiet Hours Alice')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('a quietHours patch on notification-preferences lands in the canonical push store', async () => {
    const patched = await authed(alice.accessToken, 'PATCH', '/v1/accounts/me/notification-preferences', {
      quietHours: {enabled: true, start: '21:30', end: '06:30', timezone: 'Europe/London'},
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().data.quietHours).toEqual(expect.objectContaining({enabled: true, start: '21:30', end: '06:30', timezone: 'Europe/London', manualActive: false, manualUntil: null}))

    const pushPrefs = (await authed(alice.accessToken, 'GET', '/v1/push/preferences')).json().data
    expect(pushPrefs.quietHours).toEqual(expect.objectContaining({enabled: true, start: '21:30', end: '06:30', timezone: 'Europe/London', manualActive: false, manualUntil: null}))

    // The old column is never written again.
    const row = await db.selectFrom('notification_preferences').select('quiet_hours')
      .where('actor_id', '=', alice.actorId).executeTakeFirstOrThrow()
    expect(row.quiet_hours).toEqual({})
  })

  it('a quietHours patch on push preferences is what notification-preferences reads back', async () => {
    const before = (await authed(alice.accessToken, 'GET', '/v1/push/preferences')).json().data
    const patched = await authed(alice.accessToken, 'PATCH', '/v1/push/preferences', {
      expectedVersion: before.version,
      quietHours: {enabled: true, start: '23:15', end: '07:45', timezone: 'Europe/London'},
    })
    expect(patched.statusCode).toBe(200)

    const notifPrefs = (await authed(alice.accessToken, 'GET', '/v1/accounts/me/notification-preferences')).json().data
    expect(notifPrefs.quietHours).toEqual(expect.objectContaining({enabled: true, start: '23:15', end: '07:45', timezone: 'Europe/London', manualActive: false, manualUntil: null}))
  })

  it('reads back the same default window on both endpoints before any push row exists', async () => {
    const fresh = await createVerifiedUser(`qh${randomUUID().replaceAll('-', '').slice(0, 14)}`, 'Quiet Hours Fresh')
    const notifPrefs = (await authed(fresh.accessToken, 'GET', '/v1/accounts/me/notification-preferences')).json().data
    const pushPrefs = (await authed(fresh.accessToken, 'GET', '/v1/push/preferences')).json().data
    expect(notifPrefs.quietHours).toEqual(expect.objectContaining({enabled: false, start: '22:00', end: '07:00', timezone: 'UTC', manualActive: false, manualUntil: null}))
    expect(notifPrefs.quietHours).toEqual(pushPrefs.quietHours)
  })

  it('rejects an invalid window on the notification-preferences endpoint too', async () => {
    const bad = await authed(alice.accessToken, 'PATCH', '/v1/accounts/me/notification-preferences', {
      quietHours: {enabled: true, start: '25:00', end: '07:00', timezone: 'Europe/London'},
    })
    expect(bad.statusCode).toBe(400)
    const badZone = await authed(alice.accessToken, 'PATCH', '/v1/accounts/me/notification-preferences', {
      quietHours: {enabled: true, start: '22:00', end: '07:00', timezone: 'Nowhere/Land'},
    })
    expect(badZone.statusCode).toBe(400)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }
})

const describeMigration = databaseUrl && adminDatabaseUrl ? describe : describe.skip

describeMigration.sequential('migration 162 quiet-hours rule', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_qh_162_${suffix}`
  let adminPool: pg.Pool
  let pool: pg.Pool
  let url: string
  // A-only user, B-explicit user, B-implicit user (row exists at version 1).
  const actors = {
    aOnly: `actor-qh-a-${suffix}`,
    bExplicit: `actor-qh-b-${suffix}`,
    bImplicit: `actor-qh-c-${suffix}`,
    badEnabled: `actor-qh-d-${suffix}`,
    badZone: `actor-qh-e-${suffix}`,
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()

    // Migrate to 160 only: stage a migrations dir without 161 or 162.
    const staged = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-qh-160-'))
    for (const migration of await listMigrationFiles()) {
      if (migration.id.startsWith('161') || migration.id.startsWith('162')) continue
      await fs.copyFile(migration.file, path.join(staged, migration.name))
    }
    await migrateUp(url, staged)

    pool = new pg.Pool({connectionString: url})
    const now = new Date()
    for (const [key, actorId] of Object.entries(actors)) {
      const accountId = `account-${key}-${suffix}`
      await pool.query('INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5)',
        [accountId, `qh${key}${suffix}`.slice(0, 30), 'active', now, now])
      await pool.query('INSERT INTO actors (id, account_id, kind, created_at, updated_at, version) VALUES ($1, $2, $3, $4, $5, 1)',
        [actorId, accountId, 'person', now, now])
    }
    const aWindow = JSON.stringify({enabled: true, start: '21:00', end: '06:00', timezone: 'Europe/London'})
    // A-only: window lives only in notification_preferences.
    await pool.query('INSERT INTO notification_preferences (id, actor_id, quiet_hours) VALUES ($1, $2, $3::jsonb)',
      [`np-a-${suffix}`, actors.aOnly, aWindow])
    // B-explicit: B was patched before (version 3) with its own window; A disagrees.
    await pool.query('INSERT INTO notification_preferences (id, actor_id, quiet_hours) VALUES ($1, $2, $3::jsonb)',
      [`np-b-${suffix}`, actors.bExplicit, aWindow])
    await pool.query(`INSERT INTO push_notification_preferences (actor_id, quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, version)
      VALUES ($1, true, '23:30', '08:30', 'Europe/Berlin', 3)`, [actors.bExplicit])
    // B-implicit: B row exists but was never explicitly written (version 1, defaults).
    await pool.query('INSERT INTO notification_preferences (id, actor_id, quiet_hours) VALUES ($1, $2, $3::jsonb)',
      [`np-c-${suffix}`, actors.bImplicit, aWindow])
    await pool.query('INSERT INTO push_notification_preferences (actor_id, version) VALUES ($1, 1)', [actors.bImplicit])
    // Malformed legacy rows (blocker 4): a non-boolean enabled with malformed
    // times, and an unrecognised IANA timezone. Both are schema-legal in
    // store A; 162 must sanitise them, not abort or copy them verbatim.
    await pool.query('INSERT INTO notification_preferences (id, actor_id, quiet_hours) VALUES ($1, $2, $3::jsonb)',
      [`np-d-${suffix}`, actors.badEnabled, JSON.stringify({enabled: 'banana', start: '25:99', end: 'tea', timezone: 'Nowhere/Land'})])
    await pool.query('INSERT INTO notification_preferences (id, actor_id, quiet_hours) VALUES ($1, $2, $3::jsonb)',
      [`np-e-${suffix}`, actors.badZone, JSON.stringify({enabled: true, start: '20:00', end: '05:00', timezone: 'Nowhere/Land'})])

    await migrateUp(url)
  }, 180_000)

  afterAll(async () => {
    await pool?.end()
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      await adminPool.end()
    }
  }, 120_000)

  it('copies A into B where B was never explicitly written, and creates B where missing', async () => {
    for (const actorId of [actors.aOnly, actors.bImplicit]) {
      const {rows} = await pool.query('SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone FROM push_notification_preferences WHERE actor_id = $1', [actorId])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({quiet_hours_enabled: true, quiet_hours_start: '21:00', quiet_hours_end: '06:00', timezone: 'Europe/London'})
    }
  })

  it('keeps B where B was explicitly written, even when A disagrees', async () => {
    const {rows} = await pool.query('SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone FROM push_notification_preferences WHERE actor_id = $1', [actors.bExplicit])
    expect(rows[0]).toEqual({quiet_hours_enabled: true, quiet_hours_start: '23:30', quiet_hours_end: '08:30', timezone: 'Europe/Berlin'})
  })

  it('sanitises a non-boolean enabled and malformed times instead of aborting', async () => {
    const {rows} = await pool.query('SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone FROM push_notification_preferences WHERE actor_id = $1', [actors.badEnabled])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({quiet_hours_enabled: false, quiet_hours_start: '22:00', quiet_hours_end: '07:00', timezone: 'UTC'})
  })

  it('falls back to UTC for an unrecognised IANA timezone', async () => {
    const {rows} = await pool.query('SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone FROM push_notification_preferences WHERE actor_id = $1', [actors.badZone])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({quiet_hours_enabled: true, quiet_hours_start: '20:00', quiet_hours_end: '05:00', timezone: 'UTC'})
  })

  it('clears the old column so no second copy remains', async () => {
    const {rows} = await pool.query('SELECT quiet_hours FROM notification_preferences')
    for (const row of rows) expect(row.quiet_hours).toEqual({})
  })
})
