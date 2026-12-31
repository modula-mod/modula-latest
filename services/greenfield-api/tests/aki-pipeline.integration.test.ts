import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {registerIntelligenceKnowledgeRoutes} from '../src/intelligence/knowledge/routes.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const accountA = `akipipe-a-${suffix}`
const accountB = `akipipe-b-${suffix}`

describeIfDb('AKI claim pipeline (port slice 4)', () => {
  let db: ModulaDb
  let app: FastifyInstance

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    for (const [accountId, handle] of [[accountA, `pipe-a-${suffix}`], [accountB, `pipe-b-${suffix}`]] as const) {
      await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now}).execute()
    }
    app = Fastify()
    await registerIntelligenceKnowledgeRoutes(app, db, {
      resolveAccess: async (token: string) => token === 'token-a' ? {accountId: accountA} : token === 'token-b' ? {accountId: accountB} : null,
    } as any, {profileConfig: {}, writeConfig: {}}, {enabled: true})
    await app.ready()
  })

  afterAll(async () => { await app?.close(); await db?.destroy() })

  const authA = {authorization: 'Bearer token-a'}
  const authB = {authorization: 'Bearer token-b'}

  it('decomposes text into claims, assesses each, and persists the run as proof', async () => {
    const response = await app.inject({
      method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA,
      payload: {text: 'The sky is blue. The sky is green. The archive has twelve boxes.'},
    })
    expect(response.statusCode).toBe(201)
    const run = (response.json() as any).data
    expect(run.sourceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(run.summary).toMatchObject({statements: 3, created: 3, skipped: 0})
    expect(run.claims).toHaveLength(3)
    const [blue, green, archive] = run.claims
    expect(blue).toMatchObject({subject: 'The sky', predicate: 'is', value: 'blue', polarity: 'affirm'})
    expect(blue.assessment.outcome).toBeDefined()
    // The second claim contradicts the first on the same subject/predicate:
    // the AKI assessment must surface the conflict, not hide it.
    expect(green.assessment.outcome).toBe('conflicting')
    expect(green.assessment.reasonCodes).toContain('CONTRADICTORY_CLAIM')
    expect(green.assessment.conflictingClaimIds).toContain(blue.claimId)
    expect(run.summary.conflicting).toBeGreaterThanOrEqual(1)
    expect(archive).toMatchObject({subject: 'The archive', predicate: 'has', value: 'twelve boxes'})
    // Assessed claims move out of intake state (observed -> incubating).
    for (const claim of run.claims) expect(claim.state).toBe('incubating')

    // The run is a durable artifact: fetch it back, list it.
    const fetched = await app.inject({method: 'GET', url: `/v1/intelligence/knowledge/pipeline/${run.id}`, headers: authA})
    expect(fetched.statusCode).toBe(200)
    expect((fetched.json() as any).data.id).toBe(run.id)
    const list = await app.inject({method: 'GET', url: '/v1/intelligence/knowledge/pipeline', headers: authA})
    expect((list.json() as any).data.items.map((item: any) => item.id)).toContain(run.id)

    // The claims themselves exist in the Claims Graph for the owner.
    const claims = await app.inject({method: 'GET', url: '/v1/intelligence/knowledge/claims', headers: authA})
    const claimIds = (claims.json() as any).data.items.map((item: any) => item.id)
    for (const claim of run.claims) expect(claimIds).toContain(claim.claimId)
  })

  it('records skipped statements with reasons instead of dropping them', async () => {
    const response = await app.inject({
      method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA,
      payload: {text: 'Yes. The vault is sealed.'},
    })
    expect(response.statusCode).toBe(201)
    const run = (response.json() as any).data
    expect(run.summary).toMatchObject({statements: 2, created: 1, skipped: 1})
    expect(run.claims[0]).toMatchObject({statement: 'Yes.', skipped: 'STATEMENT_TOO_SHORT'})
  })

  it('rejects malformed input with the knowledge validation shape', async () => {
    const empty = await app.inject({method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA, payload: {text: '  '}})
    expect(empty.statusCode).toBe(400)
    const extra = await app.inject({method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA, payload: {text: 'The sky is blue.', mode: 'fast'}})
    expect(extra.statusCode).toBe(400)
  })

  it('keeps runs owner-scoped', async () => {
    const created = await app.inject({
      method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA,
      payload: {text: 'The ledger is balanced.'},
    })
    const runId = (created.json() as any).data.id
    const foreign = await app.inject({method: 'GET', url: `/v1/intelligence/knowledge/pipeline/${runId}`, headers: authB})
    expect(foreign.statusCode).toBe(404)
    const foreignList = await app.inject({method: 'GET', url: '/v1/intelligence/knowledge/pipeline', headers: authB})
    expect((foreignList.json() as any).data.items).toEqual([])
  })

  it('answers CAPABILITY_DISABLED when the knowledge surface is off', async () => {
    const offApp = Fastify()
    await registerIntelligenceKnowledgeRoutes(offApp, db, {
      resolveAccess: async () => ({accountId: accountA}),
    } as any, {profileConfig: {}, writeConfig: {}}, {enabled: false})
    await offApp.ready()
    const response = await offApp.inject({method: 'POST', url: '/v1/intelligence/knowledge/pipeline', headers: authA, payload: {text: 'The sky is blue.'}})
    expect(response.statusCode).toBe(403)
    await offApp.close()
  })
})
