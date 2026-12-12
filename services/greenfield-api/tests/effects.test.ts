import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {validateEffectSpec} from '../src/domains/effects/spec.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const PNG_PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

// P9 Stage 1 (migration 154): the effect browser (list / categories /
// featured / detail), favourites, apply/use counts, admin remove/feature,
// the seeded Modula 2D pack, and story creation with an effect.
describeIfDb('P9 effects (Stage 1)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const adminHandle = `p9admin${suffix}`.slice(0, 20)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-effects-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode).toBe(200)
    const data = session.json().data
    return {
      accountId: data.accountId,
      actorId: data.actorId,
      profileId: data.profileId,
      handle,
      accessToken: data.accessToken,
    }
  }

  const authed = (token: string, method: string, url: string, payload?: unknown) =>
    app.inject({method, url, headers: {authorization: `Bearer ${token}`}, payload})

  it('applies migration 154 (registry tip now 180) and admits effect contributions', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('183')
    const check = await sql<{definition: string}>`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'greenfield_module_contributions_contribution_type_check'`.execute(db)
    expect(check.rows[0]?.definition).toContain("'effect'")
    for (const table of ['greenfield_effects', 'greenfield_effect_reviews', 'greenfield_effect_favourites', 'greenfield_effect_uses']) {
      const exists = await sql<{exists: boolean}>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS exists`.execute(db)
      expect(exists.rows[0]?.exists).toBe(true)
    }
    const column = await sql<{exists: boolean}>`SELECT COUNT(*) > 0 AS exists FROM information_schema.columns WHERE table_name = 'greenfield_story_items' AND column_name = 'effect_id'`.execute(db)
    expect(column.rows[0]?.exists).toBe(true)
  })

  it('serves the seeded Modula pack (12 approved effects) and validates every spec', async () => {
    const listed = await app.inject({method: 'GET', url: '/v1/effects?limit=50'})
    expect(listed.statusCode).toBe(200)
    const items = listed.json().data.items as Array<{slug: string; spec: unknown; source: string; status: string}>
    expect(items).toHaveLength(12)
    expect(items.map(item => item.slug).sort()).toEqual([
      'cool-dawn', 'ember', 'frost', 'golden-hour', 'midnight', 'noir', 'paper', 'rose-tint', 'soft-glow', 'studio', 'vintage-76', 'vivid-pop',
    ])
    for (const item of items) {
      expect(item.source).toBe('modula')
      expect(item.status).toBe('approved')
      expect(validateEffectSpec(item.spec)).toEqual([])
    }
    const detail = await app.inject({method: 'GET', url: '/v1/effects/golden-hour'})
    expect(detail.statusCode).toBe(200)
    expect(detail.json().data).toMatchObject({slug: 'golden-hour', category: 'colour', kind: 'filter', featured: true})
    expect(detail.json().data.spec.steps).toEqual([
      {op: 'temperature', value: 0.35},
      {op: 'saturation', value: 0.12},
      {op: 'vignette', value: 0.15},
      {op: 'fade', value: 0.05},
    ])
    const missing = await app.inject({method: 'GET', url: '/v1/effects/no-such-effect'})
    expect(missing.statusCode).toBe(404)
  })

  it('filters, searches, sorts and paginates the browser', async () => {
    const mono = await app.inject({method: 'GET', url: '/v1/effects?category=mono'})
    expect(mono.json().data.items.map((item: {slug: string}) => item.slug).sort()).toEqual(['noir', 'paper'])
    const badCategory = await app.inject({method: 'GET', url: '/v1/effects?category=nope'})
    expect(badCategory.statusCode).toBe(400)
    const search = await app.inject({method: 'GET', url: '/v1/effects?q=noir'})
    expect(search.json().data.items).toHaveLength(1)
    expect(search.json().data.items[0].slug).toBe('noir')
    const newest = await app.inject({method: 'GET', url: '/v1/effects?sort=newest&limit=5'})
    expect(newest.json().data.items).toHaveLength(5)
    expect(newest.json().data.nextCursor).toBeTruthy()
    const page2 = await app.inject({method: 'GET', url: `/v1/effects?sort=newest&limit=5&cursor=${newest.json().data.nextCursor}`})
    expect(page2.json().data.items).toHaveLength(5)
    const page3 = await app.inject({method: 'GET', url: `/v1/effects?sort=newest&limit=5&cursor=${page2.json().data.nextCursor}`})
    expect(page3.json().data.items).toHaveLength(2)
    expect(page3.json().data.nextCursor).toBeNull()
    const seen = new Set([
      ...newest.json().data.items.map((item: {slug: string}) => item.slug),
      ...page2.json().data.items.map((item: {slug: string}) => item.slug),
      ...page3.json().data.items.map((item: {slug: string}) => item.slug),
    ])
    expect(seen.size).toBe(12)
  })

  it('lists categories with counts and the featured shelf', async () => {
    const categories = await app.inject({method: 'GET', url: '/v1/effects/categories'})
    expect(categories.statusCode).toBe(200)
    const counts = Object.fromEntries(
      (categories.json().data.items as Array<{category: string; count: number}>).map(row => [row.category, row.count]),
    )
    expect(counts).toMatchObject({colour: 3, mono: 2, vintage: 1, portrait: 2, mood: 2, seasonal: 2, light: 0, fun: 0})
    const featured = await app.inject({method: 'GET', url: '/v1/effects/featured'})
    expect(featured.json().data.items.map((item: {slug: string}) => item.slug).sort()).toEqual([
      'golden-hour', 'noir', 'vivid-pop',
    ])
  })

  it('favourites an effect (idempotent) and lists favourites', async () => {
    const alice = await createVerifiedUser(`p9alice${suffix}`.slice(0, 20), 'P9 Alice')
    const unauth = await app.inject({method: 'POST', url: '/v1/effects/noir/favourite', payload: {}})
    expect(unauth.statusCode).toBe(401)
    const first = await authed(alice.accessToken, 'POST', '/v1/effects/noir/favourite', {})
    expect(first.statusCode).toBe(200)
    expect(first.json().data).toMatchObject({slug: 'noir', favourited: true, favouriteCount: 1})
    const again = await authed(alice.accessToken, 'POST', '/v1/effects/noir/favourite', {})
    expect(again.statusCode).toBe(200)
    expect(again.json().data.favouriteCount).toBe(1)
    const detail = await authed(alice.accessToken, 'GET', '/v1/effects/noir')
    expect(detail.json().data.favourited).toBe(true)
    const list = await authed(alice.accessToken, 'GET', '/v1/me/effects/favourites')
    expect(list.json().data.items.map((item: {slug: string}) => item.slug)).toEqual(['noir'])
    const removed = await authed(alice.accessToken, 'DELETE', '/v1/effects/noir/favourite')
    expect(removed.json().data).toMatchObject({favourited: false, favouriteCount: 0})
    const empty = await authed(alice.accessToken, 'GET', '/v1/me/effects/favourites')
    expect(empty.json().data.items).toHaveLength(0)
    const missing = await authed(alice.accessToken, 'POST', '/v1/effects/nope/favourite', {})
    expect(missing.statusCode).toBe(404)
  })

  it('records applies and counts uses per surface', async () => {
    const alice = await createVerifiedUser(`p9bob${suffix}`.slice(0, 20), 'P9 Bob')
    const first = await authed(alice.accessToken, 'POST', '/v1/effects/vivid-pop/apply', {surface: 'camera'})
    expect(first.statusCode).toBe(200)
    expect(first.json().data).toMatchObject({effect: {slug: 'vivid-pop'}, useCount: 1})
    const second = await authed(alice.accessToken, 'POST', '/v1/effects/vivid-pop/apply', {surface: 'reels', subjectType: 'reel', subjectId: 'reel-1'})
    expect(second.json().data.useCount).toBe(2)
    const badSurface = await authed(alice.accessToken, 'POST', '/v1/effects/vivid-pop/apply', {surface: 'live'})
    expect(badSurface.statusCode).toBe(400)
    const missing = await authed(alice.accessToken, 'POST', '/v1/effects/nope/apply', {surface: 'camera'})
    expect(missing.statusCode).toBe(404)
    const uses = await db.selectFrom('greenfield_effect_uses').select(['surface', 'subject_type']).where('effect_id', '=', first.json().data.effect.effectId).orderBy('created_at').execute()
    expect(uses.map(row => row.surface)).toEqual(['camera', 'reels'])
    expect(uses[1]?.subject_type).toBe('reel')
  })

  it('applies an effect to a story and round-trips it', async () => {
    const alice = await createVerifiedUser(`p9carol${suffix}`.slice(0, 20), 'P9 Carol')
    const created = await authed(alice.accessToken, 'POST', '/v1/stories', {
      mediaKind: 'image',
      contentType: 'image/png',
      base64: PNG_PIXEL,
      caption: 'noir story',
      visibility: 'public',
      width: 1,
      height: 1,
      effectId: 'noir',
    })
    expect(created.statusCode).toBe(201)
    const item = created.json().data.items[0]
    expect(item.effectId).toBeTruthy()
    const group = await authed(alice.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(group.json().data.items[0].effectId).toBe(item.effectId)
    const detail = await app.inject({method: 'GET', url: '/v1/effects/noir'})
    expect(detail.json().data.useCount).toBeGreaterThanOrEqual(1)
    const unknown = await authed(alice.accessToken, 'POST', '/v1/stories', {
      mediaKind: 'image',
      contentType: 'image/png',
      base64: PNG_PIXEL,
      width: 1,
      height: 1,
      effectId: 'no-such-effect',
    })
    expect(unknown.statusCode).toBe(404)
  })

  it('lets an admin feature and remove effects; non-admins cannot', async () => {
    const alice = await createVerifiedUser(`p9dave${suffix}`.slice(0, 20), 'P9 Dave')
    const admin = await createVerifiedUser(adminHandle, 'P9 Admin')
    const asUser = await authed(alice.accessToken, 'POST', '/v1/admin/effects/ember/feature', {featured: true})
    expect(asUser.statusCode).toBe(403)
    const featured = await authed(admin.accessToken, 'POST', '/v1/admin/effects/ember/feature', {featured: true})
    expect(featured.statusCode).toBe(200)
    expect(featured.json().data).toMatchObject({slug: 'ember', featured: true})
    const noReason = await authed(admin.accessToken, 'POST', '/v1/admin/effects/rose-tint/remove', {})
    expect(noReason.statusCode).toBe(400)
    const removed = await authed(admin.accessToken, 'POST', '/v1/admin/effects/rose-tint/remove', {reason: 'Test takedown'})
    expect(removed.statusCode).toBe(200)
    expect(removed.json().data.status).toBe('removed')
    const gone = await app.inject({method: 'GET', url: '/v1/effects/rose-tint'})
    expect(gone.statusCode).toBe(404)
    const applyGone = await authed(alice.accessToken, 'POST', '/v1/effects/rose-tint/apply', {surface: 'camera'})
    expect(applyGone.statusCode).toBe(400)
    const queue = await authed(admin.accessToken, 'GET', '/v1/admin/effects?status=removed')
    expect(queue.json().data.items.map((item: {slug: string}) => item.slug)).toContain('rose-tint')
    const audit = await db.selectFrom('greenfield_effect_reviews').select(['decision', 'reason']).where('effect_id', '=', removed.json().data.effectId).execute()
    expect(audit).toContainEqual(expect.objectContaining({decision: 'removed', reason: 'Test takedown'}))
  })
})
