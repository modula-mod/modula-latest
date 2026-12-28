import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {registerIntelligenceRoutes} from '../src/intelligence/routes.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const accountA = `gaiamem-a-${suffix}`
const accountB = `gaiamem-b-${suffix}`
const developmentTrust = {environment: 'development' as const, moduleAllowUntrustedDevelopmentReleases: true}

describeIfDb('GAIA memory store (port slice 3)', () => {
  let db: ModulaDb
  let app: FastifyInstance

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    for (const [accountId, handle] of [[accountA, `mem-a-${suffix}`], [accountB, `mem-b-${suffix}`]] as const) {
      await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now}).execute()
    }
    app = Fastify()
    await registerIntelligenceRoutes(app, db, {
      resolveAccess: async (token: string) => token === 'token-a' ? {accountId: accountA} : token === 'token-b' ? {accountId: accountB} : null,
    } as any, {profileConfig: {}, writeConfig: {}}, developmentTrust as any)
    await app.ready()
  })

  afterAll(async () => { await app?.close(); await db?.destroy() })

  const authA = {authorization: 'Bearer token-a'}
  const authB = {authorization: 'Bearer token-b'}

  it('remembers, recalls, overwrites, lists and forgets — owner-scoped throughout', async () => {
    const put = await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA, payload: {value: {colour: 'teal'}}})
    expect(put.statusCode).toBe(200)
    expect((put.json() as any).data.value).toEqual({colour: 'teal'})

    const recall = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA})
    expect(recall.statusCode).toBe(200)
    expect((recall.json() as any).data.value).toEqual({colour: 'teal'})

    const overwrite = await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA, payload: {value: {colour: 'ochre'}}})
    expect(overwrite.statusCode).toBe(200)
    const list = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory?kind=long_term', headers: authA})
    const items = (list.json() as any).data.items as Array<{key: string; value: unknown}>
    expect(items.filter(item => item.key === 'favourite-colour')).toHaveLength(1)
    expect(items.find(item => item.key === 'favourite-colour')?.value).toEqual({colour: 'ochre'})

    const forget = await app.inject({method: 'DELETE', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA})
    expect(forget.statusCode).toBe(200)
    const gone = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA})
    expect(gone.statusCode).toBe(404)
    const forgetAgain = await app.inject({method: 'DELETE', url: '/v1/intelligence/gaia/memory/long_term/favourite-colour', headers: authA})
    expect(forgetAgain.statusCode).toBe(404)
  })

  it('keeps kinds separate and rejects unknown kinds', async () => {
    await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/short_term/scratch', headers: authA, payload: {value: 'draft note'}})
    const wrongKind = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/long_term/scratch', headers: authA})
    expect(wrongKind.statusCode).toBe(404)
    const badKind = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/medium_term/scratch', headers: authA})
    expect(badKind.statusCode).toBe(400)
  })

  it('rejects missing and oversized values', async () => {
    const missing = await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/nothing', headers: authA, payload: {}})
    expect(missing.statusCode).toBe(400)
    const oversized = await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/huge', headers: authA, payload: {value: 'x'.repeat(20_000)}})
    expect(oversized.statusCode).toBe(400)
  })

  it('never leaks across accounts', async () => {
    await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/private-note', headers: authA, payload: {value: {secret: 'a-only'}}})
    const foreign = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/long_term/private-note', headers: authB})
    expect(foreign.statusCode).toBe(404)
    const foreignList = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory', headers: authB})
    expect((foreignList.json() as any).data.items).toEqual([])
    const foreignDelete = await app.inject({method: 'DELETE', url: '/v1/intelligence/gaia/memory/long_term/private-note', headers: authB})
    expect(foreignDelete.statusCode).toBe(404)
    const stillThere = await app.inject({method: 'GET', url: '/v1/intelligence/gaia/memory/long_term/private-note', headers: authA})
    expect(stillThere.statusCode).toBe(200)
  })

  it('flows into the GAIA query context bundle', async () => {
    await app.inject({method: 'PUT', url: '/v1/intelligence/gaia/memory/long_term/context-probe', headers: authA, payload: {value: {probe: true}}})
    const response = await app.inject({method: 'POST', url: '/v1/intelligence/gaia/query', headers: authA, payload: {message: 'Find my items', contextSource: 'test'}})
    expect(response.statusCode).toBe(200)
    const memory = (response.json() as any).data.context.memory as Array<{kind: string; key: string; value: unknown}>
    expect(memory).toContainEqual(expect.objectContaining({kind: 'long_term', key: 'context-probe', value: {probe: true}}))
  })
})
