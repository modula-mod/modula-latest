import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {registerNodusKaizenRoutes} from '../src/intelligence/kaizen/routes.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const accountA = `gates-a-${suffix}`

describeIfDb('Evolution gate route (port slice 7)', () => {
  let db: ModulaDb
  let app: FastifyInstance

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({account_id: accountA, primary_handle: `gates-${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
    app = Fastify()
    await registerNodusKaizenRoutes(app, db, {
      resolveAccess: async (token: string) => token === 'token-a' ? {accountId: accountA} : null,
    } as any, {profileConfig: {}, writeConfig: {}})
    await app.ready()
  })

  afterAll(async () => { await app?.close(); await db?.destroy() })

  const authA = {authorization: 'Bearer token-a'}
  const url = '/v1/intelligence/nodus/kaizen/gate/evaluate'

  it('evaluates a candidate end-to-end and changes nothing', async () => {
    const response = await app.inject({method: 'POST', url, headers: authA, payload: {domain: 'logic', evidenceScore: 0.9, riskScore: 0.2}})
    expect(response.statusCode).toBe(200)
    const verdict = (response.json() as any).data
    expect(verdict).toMatchObject({
      domain: 'logic',
      outcome: 'promote_eligible',
      approval: 'admin',
      thresholds: {evidenceThreshold: 0.7, riskLimit: 0.5},
      notEvaluated: ['key_registration', 'value_bounds'],
    })
    // Read-only: the account still has no kaizen proposals or applied state.
    const proposals = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/proposals', headers: authA})
    expect((proposals.json() as any).data.proposals).toEqual([])
  })

  it('validates input with the kaizen error shape', async () => {
    const bad = await app.inject({method: 'POST', url, headers: authA, payload: {domain: 'web', evidenceScore: 0.5, riskScore: 0.5}})
    expect(bad.statusCode).toBe(400)
  })

  it('requires authentication', async () => {
    const response = await app.inject({method: 'POST', url, payload: {domain: 'ui', evidenceScore: 0.5, riskScore: 0.5}})
    expect(response.statusCode).toBe(401)
  })
})
