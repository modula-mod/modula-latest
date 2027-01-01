import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import pg from 'pg'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const GAME = 'digital.modula.games.marker-test'

describeIfDb('locked spaces and game markers (finds 500-501)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = Date.now().toString(36)
  const databaseName = `modula_x500_${process.pid}_${Date.now()}`
  let me: {accountId: string; accessToken: string; email: string; password: string}
  let other: {accountId: string; accessToken: string}
  const sessionId = `marker-session-${suffix}`

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${databaseName}" OWNER modula_migrator`)
    await admin.end()
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${databaseName}`
    Object.assign(process.env, {
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_TEST_INBAND_AUTH_TOKENS: '1', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4041',
      MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4041', MODULA_DATABASE_URL: url.toString(), MODULA_DATABASE_MIGRATOR_URL: url.toString(),
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite', MODULA_ATPROTO_ENABLED: 'false', MODULA_RATE_LIMIT_ENABLED: 'false',
      MODULA_MEDIA_ROOT: `/tmp/modula-x500-${process.pid}`, MODULA_GUBIC_PLAY_ENABLED: 'true',
    })
    await migrateUp(url.toString())
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    me = await createUser(`x500me${suffix}`.slice(0, 20))
    other = await createUser(`x500other${suffix}`.slice(0, 20))
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({publisher_id: 'pub-x500-test', display_name: 'Marker Test', website: null, status: 'verified', trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null} as any).execute()
    await db.insertInto('greenfield_game_catalogue_entries').values({game_id: GAME, publisher_id: 'pub-x500-test', origin_type: 'independent-publisher', genre: 'Arcade', runtime_category: 'html5-javascript', availability: 'available', publication_status: 'draft'} as any).execute()
    await db.insertInto('greenfield_gubic_play_sessions').values({
      session_id: sessionId, account_id: me.accountId, game_id: GAME, release_version: '1.0.0',
      lobby_id: null, client_platform: 'ios', status: 'active',
      started_at: new Date(now.getTime() - 120_000), last_heartbeat_at: now, ended_at: null, duration_seconds: null,
    }).execute()
  })

  afterAll(async () => {
    delete process.env.MODULA_GUBIC_PLAY_ENABLED
    await app?.close()
    await db?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [databaseName])
    await admin.query(`DROP DATABASE "${databaseName}"`)
    await admin.end()
  })

  const call = (method: string, url: string, token: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${token}`}, payload: payload as any})

  it('a locked space withholds label and modules until step-up unlock, then stops again', async () => {
    const created = await call('POST', '/v1/me/locked-spaces', me.accessToken,
      {label: 'Quiet things', moduleIds: ['digital.modula.vault-notes']})
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data).toMatchObject({locked: true, label: null, modules: null})
    expect(created.json().data.capabilities.osInvisibility).toBe(false)
    const spaceId = created.json().data.spaceId as string

    const listed = await call('GET', '/v1/me/locked-spaces', me.accessToken)
    expect(JSON.stringify(listed.json())).not.toContain('Quiet things')
    expect(JSON.stringify(listed.json())).not.toContain('vault-notes')
    // Changes and deletion are refused blind; another identity sees nothing.
    expect((await call('POST', `/v1/me/locked-spaces/${spaceId}/modules`, me.accessToken, {moduleId: 'digital.modula.other'})).statusCode).toBe(403)
    expect((await call('DELETE', `/v1/me/locked-spaces/${spaceId}`, me.accessToken)).statusCode).toBe(403)
    expect((await call('POST', `/v1/me/locked-spaces/${spaceId}/unlock`, other.accessToken)).statusCode).toBe(404)

    const unlocked = await call('POST', `/v1/me/locked-spaces/${spaceId}/unlock`, me.accessToken)
    expect(unlocked.statusCode, unlocked.body).toBe(200)
    expect(unlocked.json().data).toMatchObject({locked: false, label: 'Quiet things', modules: ['digital.modula.vault-notes']})

    const second = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email: me.email, password: me.password}})
    expect(second.statusCode).toBe(200)
    const secondToken = second.json().data.accessToken
    const hidden = await call('GET', '/v1/me/locked-spaces', secondToken)
    expect(hidden.json().data.spaces[0]).toMatchObject({locked: true, label: null, modules: null})
    expect((await call('DELETE', `/v1/me/locked-spaces/${spaceId}`, secondToken)).statusCode).toBe(403)
    for (const id of ['digital.modula.other', 'digital.modula.vault-notes']) {
      const probe = await call('POST', '/v1/me/locked-spaces', secondToken, {label: 'Probe', moduleIds: [id]})
      expect(probe.statusCode).toBe(403)
    }
    const records = '/v1/modules/digital.modula.vault-notes/records'
    for (const [method, suffix, body] of [['GET', '/notes', undefined], ['GET', '/sync', undefined], ['POST', '/notes', {}]] as const) {
      const denied = await call(method, records + suffix, secondToken, body)
      expect(denied.statusCode, denied.body).toBe(403)
      expect(denied.json().error.message).toBe('Unlock this module on this device')
    }
    expect((await call('GET', records + '/notes', me.accessToken)).body).not.toContain('Unlock this module on this device')

    // An expired window is locked on read, with no sweeper involved.
    await db.updateTable('greenfield_locked_spaces').set({unlocked_until: new Date(Date.now() - 1000)})
      .where('space_id', '=', spaceId).execute()
    const expired = await call('GET', '/v1/me/locked-spaces', me.accessToken)
    expect(expired.json().data.spaces[0]).toMatchObject({locked: true, label: null, modules: null})
  })

  it('markers sit on the real session, in order, with recording off', async () => {
    const game = await call('POST', `/v1/gubic/sessions/${sessionId}/markers`, me.accessToken,
      {source: 'game', eventKey: 'boss.defeated', offsetMs: 60_000})
    expect(game.statusCode, game.body).toBe(201)
    expect(game.json().data.recording).toMatchObject({enabled: false, state: 'off', defaultOn: false})
    const player = await call('POST', `/v1/gubic/sessions/${sessionId}/markers`, me.accessToken,
      {label: 'That jump', offsetMs: 30_000})
    expect(player.statusCode, player.body).toBe(201)
    // Later than the session reached, and another identity entirely.
    expect((await call('POST', `/v1/gubic/sessions/${sessionId}/markers`, me.accessToken, {offsetMs: 3_600_000})).statusCode).toBe(400)
    expect((await call('GET', `/v1/gubic/sessions/${sessionId}/markers`, other.accessToken)).statusCode).toBe(404)

    const listed = await call('GET', `/v1/gubic/sessions/${sessionId}/markers`, me.accessToken)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().data.markers.map((marker: any) => marker.offsetMs)).toEqual([30_000, 60_000])
    expect(listed.json().data).toMatchObject({gameId: GAME, recording: {enabled: false}})
  })

  async function createUser(handle: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.invalid`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    return {email, password, accountId: register.json().data.accountId as string, accessToken: session.json().data.accessToken as string}
  }
})
