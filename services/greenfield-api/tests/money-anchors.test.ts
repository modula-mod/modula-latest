import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {FakeAnchorTransport, MoneyAnchorSubmitter} from '../src/domains/monetisation/anchors.js'
import {FakePaymentProvider} from '../src/domains/monetisation/providers/fake.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Money x DIMON anchors (migration 203, LINKAGE-DESIGN.md): the
// recorder writes chained anchor rows in the settlement transaction
// when MODULA_MONEY_ANCHOR_ENABLED is on, writes nothing when it is
// off, the submitter confirms rows through a (fake) transport, and
// the developer verify read is developer-gated. Disposable Postgres
// only; the fake payment provider stands in for Stripe.
describeIfDb('Money anchors (migration 203)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let appOff: Awaited<ReturnType<typeof createServer>>['app'] | null = null
  let dbOff: Awaited<ReturnType<typeof createServer>>['db'] | null = null
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const fake = new FakePaymentProvider('test-webhook-secret')

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-money-anchors-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4061'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4061'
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
    process.env.MODULA_MONETISATION_ENABLED = 'true'
    process.env.MODULA_MONEY_ANCHOR_ENABLED = 'true'
    process.env.MODULA_ADMIN_HANDLES = `anchor-operator-${suffix}`
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    expect(config.monetisation.anchorEnabled).toBe(true)
    const created = await createServer(config, {monetisationProvider: fake})
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await appOff?.close()
    await dbOff?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; handle: string; accessToken: string}
  const adultDateOfBirth = new Date(Date.UTC(1990, 0, 1))
  let testClient = 100
  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      remoteAddress: `192.0.2.${++testClient}`,
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    await db.updateTable('greenfield_accounts').set({date_of_birth: adultDateOfBirth}).where('account_id', '=', accountId).execute()
    return {accountId, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  async function postWebhook(event: Record<string, unknown>) {
    const raw = JSON.stringify(event)
    return app.inject({
      method: 'POST',
      url: '/v1/monetisation/webhooks/stripe',
      headers: {'stripe-signature': fake.signWebhook(Buffer.from(raw, 'utf8')), 'content-type': 'application/json'},
      payload: raw,
    })
  }

  it('applies migration 203', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('203')
  })

  it('records a chained settle + refund anchor pair, verifies it as a developer, and confirms it via the fake transport', async () => {
    const creator = await createVerifiedUser(`anchor-creator-${suffix}`, 'Anchor Creator')
    const fan = await createVerifiedUser(`anchor-fan-${suffix}`, 'Anchor Fan')
    const operator = await createVerifiedUser(`anchor-operator-${suffix}`, 'Anchor Operator')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const tipped = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 6000})
    expect(tipped.statusCode, tipped.body).toBe(201)
    const tip = tipped.json().data.tip

    const settled = await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    expect(settled.json().data).toMatchObject({received: true, settled: true})

    let anchors = await db.selectFrom('greenfield_money_anchors').selectAll().where('aggregate_id', '=', tip.tipId).orderBy('created_at', 'asc').execute()
    expect(anchors).toHaveLength(1)
    expect(anchors[0]).toMatchObject({event_type: 'creator.tip-settled', aggregate_type: 'creatorTip', status: 'pending', attempts: 0})
    expect(anchors[0].prev_hash).toBe('GENESIS')
    expect((anchors[0].record as {amountMinor: number}).amountMinor).toBe(6000)
    expect((anchors[0].record as {providerReference: string}).providerReference).toBe(tip.providerReference)

    const refunded = await postWebhook({
      type: 'charge.refunded',
      data: {object: {payment_intent: tip.providerReference, amount_refunded: 6000}},
    })
    expect(refunded.json().data).toMatchObject({received: true, settled: true})

    anchors = await db.selectFrom('greenfield_money_anchors').selectAll().where('aggregate_id', '=', tip.tipId).orderBy('created_at', 'asc').execute()
    expect(anchors).toHaveLength(2)
    expect(anchors[1].event_type).toBe('creator.tip-refunded')
    expect(anchors[1].prev_hash).toBe(anchors[0].event_hash)

    // Developer verify read: the operator (admin handle, adult) can
    // read it; the fan cannot.
    const verify = await authed(operator, 'GET', `/v1/dev/money/anchors/creatorTip/${tip.tipId}`)
    expect(verify.statusCode, verify.body).toBe(200)
    expect(verify.json().data).toMatchObject({found: true, hashMatches: true, status: 'pending'})
    expect(verify.json().data.eventHash).toBe(anchors[1].event_hash)
    const refused = await authed(fan, 'GET', `/v1/dev/money/anchors/creatorTip/${tip.tipId}`)
    expect(refused.statusCode).toBe(403)

    // Submitter with the fake transport confirms both rows and stores
    // the receipt fields.
    const submitter = new MoneyAnchorSubmitter(db, new FakeAnchorTransport(), join(root, 'bundles'))
    const drained = await submitter.drain()
    expect(drained).toEqual({confirmed: 2, failed: 0, retried: 0})
    const confirmed = await db.selectFrom('greenfield_money_anchors').selectAll().where('aggregate_id', '=', tip.tipId).orderBy('created_at', 'asc').execute()
    for (const row of confirmed) {
      expect(row.status).toBe('confirmed')
      expect(row.dimon_chain_id).toBe('dimon-devnet-anchor-1')
      expect(row.dimon_asset_id).toBe(`asset-fake-${row.event_hash.slice(0, 16)}`)
      expect(row.dimon_tx_hash).toBeTruthy()
      expect(Number(row.dimon_height)).toBe(4242)
    }
  })

  it('submitter with a failing transport leaves rows pending with an error', async () => {
    const creator = await createVerifiedUser(`anchor-fail-creator-${suffix}`, 'Anchor Fail Creator')
    const fan = await createVerifiedUser(`anchor-fail-fan-${suffix}`, 'Anchor Fail Fan')
    await authed(creator, 'POST', '/v1/creator/monetisation/enable', {})
    const tipped = await authed(fan, 'POST', '/v1/creator/tips', {creatorHandle: creator.handle, amountMinor: 1000})
    const tip = tipped.json().data.tip
    await postWebhook({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    const submitter = new MoneyAnchorSubmitter(db, new FakeAnchorTransport({fail: true}), join(root, 'bundles-fail'))
    const drained = await submitter.drain()
    expect(drained.retried).toBe(1)
    expect(drained.confirmed).toBe(0)
    const row = await db.selectFrom('greenfield_money_anchors').selectAll().where('aggregate_id', '=', tip.tipId).executeTakeFirstOrThrow()
    expect(row.status).toBe('pending')
    expect(row.attempts).toBe(1)
    expect(row.last_error).toContain('Fake DIMON anchor transport failure')
  })

  it('flag off writes no anchor rows', async () => {
    process.env.MODULA_MONEY_ANCHOR_ENABLED = 'false'
    process.env.MODULA_API_PORT = '4062'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4062'
    const config = loadConfig()
    expect(config.monetisation.anchorEnabled).toBe(false)
    const created = await createServer(config, {monetisationProvider: fake})
    appOff = created.app
    dbOff = created.db
    await appOff.ready()
    process.env.MODULA_MONEY_ANCHOR_ENABLED = 'true'
    process.env.MODULA_API_PORT = '4061'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4061'

    const before = await dbOff.selectFrom('greenfield_money_anchors').select('anchor_id').execute()
    // Settle a tip end-to-end on the flag-off server, reusing users
    // registered on the main app (same database).
    const creator = await createVerifiedUser(`anchor-off-creator-${suffix}`, 'Anchor Off Creator')
    const fan = await createVerifiedUser(`anchor-off-fan-${suffix}`, 'Anchor Off Fan')
    const headers = (user: User) => ({authorization: `Bearer ${user.accessToken}`})
    await appOff.inject({method: 'POST', url: '/v1/creator/monetisation/enable', headers: headers(creator), payload: {}})
    const tipped = await appOff.inject({
      method: 'POST',
      url: '/v1/creator/tips',
      headers: headers(fan),
      payload: {creatorHandle: creator.handle, amountMinor: 2000},
    })
    expect(tipped.statusCode, tipped.body).toBe(201)
    const tip = tipped.json().data.tip
    const raw = JSON.stringify({
      type: 'payment_intent.succeeded',
      data: {object: {id: tip.providerReference, metadata: {modula_kind: 'tip', modula_id: tip.tipId}}},
    })
    const settled = await appOff.inject({
      method: 'POST',
      url: '/v1/monetisation/webhooks/stripe',
      headers: {'stripe-signature': fake.signWebhook(Buffer.from(raw, 'utf8')), 'content-type': 'application/json'},
      payload: raw,
    })
    expect(settled.json().data).toMatchObject({received: true, settled: true})
    const after = await dbOff.selectFrom('greenfield_money_anchors').select('anchor_id').execute()
    expect(after).toHaveLength(before.length)
  })
})
