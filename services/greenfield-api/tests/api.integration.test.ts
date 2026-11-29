import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {runSeed} from '../seeds/preview-seed.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip

describeIf('Modula API integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4021'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4021'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'true'
    process.env.MODULA_RELEASE_SHA = 'test-api-sha'
    process.env.MODULA_RELEASE_BUILT_AT = '2026-08-11T00:00:00.000Z'
    process.env.MODULA_WORKER_RELEASE_SHA = 'test-worker-sha'
    process.env.MODULA_MAIL_PROVISIONER_RELEASE_SHA = 'test-provisioner-sha'
    await migrateUp(databaseUrl!)
    await runSeed(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('validates configuration refuses wildcard CORS', () => {
    expect(() =>
      loadConfig({
        ...process.env,
        MODULA_ALLOWED_ORIGINS: '*',
        MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4021',
        MODULA_DATABASE_URL: databaseUrl!,
      }),
    ).toThrow(/origin list/)
  })

  it('lives without database dependency', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/health/live'})
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.meta.requestId).toBeTruthy()
  })

  it('is ready after migrations and seed', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/health/ready'})
    expect(res.statusCode).toBe(200)
    expect(res.json().data.status).toBe('ready')
  })

  it('stays ready when the schema is ahead of the code', async () => {
    // A rollback runs old code on a newer schema: the applied tip is a
    // migration the code does not know. Readiness must tolerate that.
    await sql`INSERT INTO schema_migrations (id, name) VALUES ('999_readiness_probe', '999_readiness_probe.sql')`.execute(db)
    try {
      const res = await app.inject({method: 'GET', url: '/v1/health/ready'})
      expect(res.statusCode).toBe(200)
      expect(res.json().data.status).toBe('ready')
    } finally {
      await sql`DELETE FROM schema_migrations WHERE id = '999_readiness_probe'`.execute(db)
    }
  })

  it('exposes release identity without secrets', async () => {
    const plain = await app.inject({method: 'GET', url: '/version.json'})
    expect(plain.statusCode).toBe(200)
    expect(plain.json()).toMatchObject({
      app: 'modula',
      service: 'greenfield-api',
      commit: 'test-api-sha',
      worker: {service: 'greenfield-worker', expectedCommit: 'test-worker-sha'},
      mailProvisioner: {service: 'modula-mail-provisioner', expectedCommit: 'test-provisioner-sha'},
    })
    expect(JSON.stringify(plain.json())).not.toMatch(/token|password|secret/i)

    const version = await app.inject({method: 'GET', url: '/v1/version'})
    expect(version.statusCode).toBe(200)
    expect(version.json().data.commit).toBe('test-api-sha')
  })

  it('returns metadata capabilities', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/meta'})
    const body = res.json()
    expect(body.data.capabilities.publicRead).toBe(true)
    expect(body.data.capabilities.authentication).toBe(true)
    expect(body.data.capabilities.mutations).toBe(true)
    expect(body.data.capabilities.greenfieldAccounts).toBe(true)
    expect(body.data.backend).toBe('greenfield')
    // AT Protocol is an optional bridge and disabled by default.
    expect(body.data.capabilities.atprotoOAuth).toBe(false)
    expect(body.data.capabilities.atprotoBridgeOptional).toBe(true)
  })

  it('returns home feed and profile', async () => {
    // Anonymous callers cannot have a following graph; exercise the public
    // discovery feed explicitly instead of expecting private relationship data.
    const feed = await app.inject({method: 'GET', url: '/v1/feed/home?mode=forYou'})
    expect(feed.statusCode).toBe(200)
    expect(feed.json().data.items.length).toBeGreaterThan(0)
    const profile = await app.inject({method: 'GET', url: '/v1/profiles/andrei.modula'})
    expect(profile.statusCode).toBe(200)
    expect(profile.json().data.handle).toBe('andrei.modula')
  })

  it('rejects missing profile and invalid handle', async () => {
    const missing = await app.inject({method: 'GET', url: '/v1/profiles/missing.modula'})
    expect(missing.statusCode).toBe(404)
    const invalid = await app.inject({method: 'GET', url: '/v1/profiles/ab'})
    expect(invalid.statusCode).toBe(400)
  })

  it('rejects excessive page size and invalid cursor', async () => {
    const large = await app.inject({method: 'GET', url: '/v1/feed/home?limit=999'})
    expect(large.statusCode).toBe(400)
    const cursor = await app.inject({method: 'GET', url: '/v1/feed/home?cursor=' + 'x'.repeat(600)})
    expect(cursor.statusCode).toBe(400)
  })

  it('allows and rejects CORS origins', async () => {
    const allow = await app.inject({
      method: 'GET',
      url: '/v1/meta',
      headers: {origin: 'https://modula.digital'},
    })
    expect(allow.headers['access-control-allow-origin']).toBe('https://modula.digital')
    const deny = await app.inject({
      method: 'GET',
      url: '/v1/meta',
      headers: {origin: 'https://evil.example'},
    })
    expect(deny.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('requires authentication for write routes', async () => {
    const res = await app.inject({method: 'POST', url: '/v1/posts', payload: {text: 'nope'}})
    expect(res.statusCode).toBe(401)
    expect(res.json().error.code).toBe('UNAUTHENTICATED')
  })

  it('serves discover activity and reels', async () => {
    for (const path of ['/v1/discover', '/v1/activity', '/v1/reels']) {
      const res = await app.inject({method: 'GET', url: path})
      expect(res.statusCode).toBe(200)
      expect(res.json().ok).toBe(true)
    }
  })
})

describe('config unit', () => {
  it('refuses non-https public URL in preview', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        MODULA_ENVIRONMENT: 'preview',
        MODULA_API_HOST: '127.0.0.1',
        MODULA_API_PORT: '4020',
        MODULA_PUBLIC_API_URL: 'http://api.example',
        MODULA_DATABASE_URL: 'postgresql://modula_api:secret@db/modula',
        MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
        MODULA_PREVIEW_WRITES_ENABLED: 'false',
      }),
    ).toThrow(/HTTPS/)
  })
})
