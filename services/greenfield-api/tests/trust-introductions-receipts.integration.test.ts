import {rm} from 'node:fs/promises'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Trust slices (Matei's ideas 2026-12-12, Modula 14 + 15; migration
 * 187 provisional) on disposable Postgres: double opt-in introductions
 * (mutual-follow gate, generic ineligibility, a decline nobody can
 * attribute, expiry, cooldown, and nothing created between the parties)
 * and scoped trust receipts (derived facts with sources, no score, no
 * paid tier, private profiles not readable).
 */
describeIfDb('Trust: introductions + receipts (migration 187)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let suffix = ''
  const mediaRoot = `/tmp/modula-trust-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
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
    suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  const h = (name: string) => `${name}${suffix}`.slice(0, 28)

  it('both must say yes, and connecting creates no follow and no conversation', async () => {
    const host = await createUser(h('thost'), 'Host')
    const one = await createUser(h('tone'), 'One')
    const two = await createUser(h('ttwo'), 'Two')
    await mutual(host, one); await mutual(host, two)

    const created = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: two.handle, secondHandle: one.handle, note: 'You both mend bicycles.'})
    expect(created.statusCode, created.body).toBe(201)
    const intro = created.json().data.introduction
    expect(intro).toMatchObject({state: 'pending', role: 'introducer', yourDecision: null})
    // No decision field for anyone else exists in the shape.
    expect(JSON.stringify(intro)).not.toContain('partyADecision')
    expect(JSON.stringify(intro)).not.toContain('decisions')

    // Same pair, other order: already open.
    const again = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    expect(again.statusCode).toBe(409)

    // The introducer cannot answer for a party.
    expect((await authed(host, 'POST', `/v1/me/introductions/${intro.id}/accept`)).statusCode).toBe(404)

    const first = await authed(one, 'POST', `/v1/me/introductions/${intro.id}/accept`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().data.introduction).toMatchObject({state: 'pending', yourDecision: 'accepted'})
    // Answering twice is a conflict.
    expect((await authed(one, 'POST', `/v1/me/introductions/${intro.id}/decline`)).statusCode).toBe(409)
    // The other party still cannot see that the first accepted.
    const twoList = await authed(two, 'GET', '/v1/me/introductions')
    const seen = twoList.json().data.introductions.find((i: any) => i.id === intro.id)
    expect(seen).toMatchObject({state: 'pending', yourDecision: 'pending'})
    expect(JSON.stringify(seen)).not.toContain('accepted')

    const second = await authed(two, 'POST', `/v1/me/introductions/${intro.id}/accept`)
    expect(second.json().data.introduction.state).toBe('connected')

    // Nothing was created between them.
    const follows = await db.selectFrom('follows').select('id')
      .where(eb => eb.or([
        eb.and([eb('follower_actor_id', '=', one.actorId), eb('followed_actor_id', '=', two.actorId)]),
        eb.and([eb('follower_actor_id', '=', two.actorId), eb('followed_actor_id', '=', one.actorId)]),
      ])).execute()
    expect(follows).toHaveLength(0)
  })

  it('a decline is unattributable, cools down, and ineligibility says nothing', async () => {
    const host = await createUser(h('dhost'), 'D Host')
    const one = await createUser(h('done'), 'D One')
    const two = await createUser(h('dtwo'), 'D Two')
    const stranger = await createUser(h('dstr'), 'Stranger')
    await mutual(host, one); await mutual(host, two)

    // No mutual follow with the stranger: one generic conflict.
    const refused = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: stranger.handle})
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.message).toBe('That introduction cannot be made')
    // A missing handle reads exactly the same.
    const missing = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: h('nobody')})
    expect(missing.statusCode).toBe(409)
    expect(missing.json().error.message).toBe('That introduction cannot be made')

    const created = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    const intro = created.json().data.introduction
    const declined = await authed(one, 'POST', `/v1/me/introductions/${intro.id}/decline`)
    expect(declined.json().data.introduction).toMatchObject({state: 'closed', yourDecision: 'declined'})

    for (const viewer of [host, two]) {
      const list = await authed(viewer, 'GET', '/v1/me/introductions')
      const seen = list.json().data.introductions.find((i: any) => i.id === intro.id)
      expect(seen.state).toBe('closed')
      // Closed, with nothing in the payload saying who declined.
      expect(JSON.stringify(seen)).not.toContain('declined')
    }
    // The same introducer cannot re-ask the pair.
    const reask = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    expect(reask.statusCode).toBe(409)
    // An outsider sees nothing at all.
    const outside = await authed(stranger, 'GET', '/v1/me/introductions')
    expect(outside.json().data.introductions).toHaveLength(0)
    expect((await authed(stranger, 'POST', `/v1/me/introductions/${intro.id}/accept`)).statusCode).toBe(404)
  })

  it('blocks and expiry end requests; the introducer can cancel', async () => {
    const host = await createUser(h('xhost'), 'X Host')
    const one = await createUser(h('xone'), 'X One')
    const two = await createUser(h('xtwo'), 'X Two')
    await mutual(host, one); await mutual(host, two)
    const now = new Date()
    await db.insertInto('blocks').values({
      id: `blk-${suffix}`, blocker_actor_id: one.actorId, blocked_actor_id: two.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    const blocked = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.message).toBe('That introduction cannot be made')
    await db.deleteFrom('blocks').where('id', '=', `blk-${suffix}`).execute()

    const created = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    const intro = created.json().data.introduction
    await db.updateTable('introductions')
      .set({expires_at: new Date(Date.now() - 1000)}).where('id', '=', intro.id).execute()
    const list = await authed(one, 'GET', '/v1/me/introductions')
    expect(list.json().data.introductions.find((i: any) => i.id === intro.id).state).toBe('expired')
    expect((await authed(one, 'POST', `/v1/me/introductions/${intro.id}/accept`)).statusCode).toBe(409)

    expect((await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})).statusCode).toBe(409)
    await db.updateTable('introductions').set({resolved_at: new Date(Date.now() - 91 * 86_400_000)})
      .where('id', '=', intro.id).execute()
    const fresh = await authed(host, 'POST', '/v1/me/introductions',
      {firstHandle: one.handle, secondHandle: two.handle})
    expect(fresh.statusCode, fresh.body).toBe(201)
    const cancelled = await authed(host, 'POST',
      `/v1/me/introductions/${fresh.json().data.introduction.id}/cancel`)
    expect(cancelled.json().data.introduction.state).toBe('cancelled')
  })

  it('receipts are scoped derived facts with sources, no score, no paid tier', async () => {
    const viewer = await createUser(h('rview'), 'Viewer')
    const subject = await createUser(h('rsubj'), 'Subject')
    const now = new Date()
    await db.insertInto('greenfield_verification_statuses').values({
      account_id: subject.accountId, state: 'verified', verification_type: 'person',
      active_application_id: null, effective_at: now, reverification_due_at: null,
      revision: 1, updated_at: now, verified_via: 'application', verified_by_org_id: null,
    } as never)
      .onConflict(oc => oc.column('account_id').doUpdateSet({state: 'verified' as never, updated_at: now}))
      .execute()

    const res = await authed(viewer, 'GET', `/v1/profiles/${subject.handle}/trust-receipts`)
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.globalScore).toBeNull()
    expect(data.receipts.map((r: any) => r.kind).sort()).toEqual(['identity_created', 'verified'])
    for (const receipt of data.receipts) {
      expect(receipt.scope).toBeTruthy()
      expect(receipt.source.kind).toBeTruthy()
      expect(receipt.asOf).toBeTruthy()
      expect(receipt).not.toHaveProperty('score')
    }
    expect(JSON.stringify(data)).not.toContain('paid')
    expect(JSON.stringify(data)).not.toContain(subject.accountId)

    // Revoked verification produces no receipt, and no negative one.
    await db.updateTable('greenfield_verification_statuses')
      .set({state: 'revoked' as never}).where('account_id', '=', subject.accountId).execute()
    const after = await authed(viewer, 'GET', `/v1/profiles/${subject.handle}/trust-receipts`)
    expect(after.json().data.receipts.map((r: any) => r.kind)).toEqual(['identity_created'])

    // A private profile is not readable by a stranger, and reads as missing.
    await db.updateTable('profiles').set({visibility: 'private'})
      .where('actor_id', '=', subject.actorId).execute()
    expect((await authed(viewer, 'GET', `/v1/profiles/${subject.handle}/trust-receipts`)).statusCode).toBe(404)
    expect((await authed(subject, 'GET', `/v1/profiles/${subject.handle}/trust-receipts`)).statusCode).toBe(200)
    // Signed out is refused.
    expect((await app.inject({method: 'GET', url: `/v1/profiles/${viewer.handle}/trust-receipts`})).statusCode).toBe(401)
  })

  async function mutual(a: any, b: any) {
    const now = new Date()
    await db.insertInto('follows').values([
      {id: `f-${a.actorId}-${b.actorId}`.slice(0, 120), follower_actor_id: a.actorId, followed_actor_id: b.actorId,
        created_at: now, updated_at: now, deleted_at: null, version: 1},
      {id: `f-${b.actorId}-${a.actorId}`.slice(0, 120), follower_actor_id: b.actorId, followed_actor_id: a.actorId,
        created_at: now, updated_at: now, deleted_at: null, version: 1},
    ]).execute()
  }

  async function createUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, dateOfBirth: '1990-01-01', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const profile = await db.selectFrom('profiles').select('actor_id').where('handle', '=', handle).executeTakeFirstOrThrow()
    return {accountId: account.json().data.accountId as string, actorId: profile.actor_id, accessToken, handle}
  }

  async function authed(user: any, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
