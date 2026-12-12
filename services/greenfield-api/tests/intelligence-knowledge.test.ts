/**
 * Intelligence knowledge (migration 176): claims, evidence, Claims Graph
 * relations and the deterministic AKI lifecycle against a scratch Postgres
 * (MODULA_TEST_DATABASE_URL) with a real booted server. Fake accounts and
 * fake claims only; no model call, no network, no URL fetching.
 */
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4031',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4031',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED: 'true',
    ...overrides,
  }
}

describeIfDb('Intelligence knowledge integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function latestMailCode(accountId: string): Promise<string> {
    const row = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error('No verification code found')
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId as string
    const verify = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: await latestMailCode(accountId)}})
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, accessToken: login.json().data.accessToken as string}
  }

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const base = '/v1/intelligence/knowledge/claims'
  const post = (token: string, url: string, payload?: object) =>
    app.inject({method: 'POST', url, headers: auth(token), ...(payload ? {payload} : {})})
  const reason = (res: {json: () => any}) => res.json().error.details.reasonCode

  async function createClaim(token: string, patch: object = {}) {
    const res = await post(token, base, {
      scope: 'personal', kind: 'user_preference', subject: 'tea', predicate: 'preferred',
      value: 'green', polarity: 'affirm', statement: 'I prefer green tea', ...patch,
    })
    expect(res.statusCode).toBe(201)
    return res.json().data
  }

  async function toCanonical(token: string, id: string) {
    expect((await post(token, `${base}/${id}/assess`)).statusCode).toBe(200)
    expect((await post(token, `${base}/${id}/validate`)).statusCode).toBe(200)
    const promoted = await post(token, `${base}/${id}/promote`)
    expect(promoted.statusCode).toBe(200)
    return promoted.json().data
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 120_000)

  beforeEach(async () => { await db.deleteFrom('greenfield_auth_rate_limits').execute() })
  afterAll(async () => { await app?.close(); await db?.destroy() })

  it('runs the migration chain to the tip and requires authentication', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('182')
    expect((await app.inject({method: 'GET', url: base})).statusCode).toBe(401)
  })

  it('answers CAPABILITY_DISABLED on every route while the flag is off', async () => {
    Object.assign(process.env, configEnv({MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED: 'false', MODULA_API_PORT: '4032'}))
    const off = await createServer(loadConfig())
    try {
      await off.app.ready()
      for (const [method, url] of [
        ['POST', base], ['GET', base],
        ['GET', `${base}/${randomUUID()}`], ['DELETE', `${base}/${randomUUID()}`],
        ['POST', `${base}/${randomUUID()}/assess`], ['POST', `${base}/${randomUUID()}/promote`],
        ['GET', `${base}/${randomUUID()}/events`],
      ] as const) {
        const res = await off.app.inject({method, url})
        expect(res.json().error.code).toBe('CAPABILITY_DISABLED')
      }
    } finally {
      await off.app.close()
      await off.db.destroy()
      Object.assign(process.env, configEnv())
    }
  }, 60_000)

  it('rejects platform, public, local-only, delegation, confidence and unknown fields', async () => {
    const {accessToken} = await createVerifiedAccount('scope')
    const body = {scope: 'personal', kind: 'user_preference', subject: 's', predicate: 'p', value: 'v', polarity: 'affirm', statement: 'x'}
    for (const [patch, code] of [
      [{scope: 'platform'}, 'SCOPE_NOT_AVAILABLE'],
      [{scope: 'public'}, 'SCOPE_NOT_AVAILABLE'],
      [{privacyClass: 'local_only'}, 'LOCAL_ONLY_NOT_ACCEPTED'],
      [{kind: 'permission_delegation'}, 'AUTHORITY_RECORD_NOT_KNOWLEDGE'],
      [{confidence: 0.9}, 'UNKNOWN_FIELD'],
      [{state: 'canonical'}, 'UNKNOWN_FIELD'],
      [{surprise: true}, 'UNKNOWN_FIELD'],
    ] as const) {
      const res = await post(accessToken, base, {...body, ...patch})
      expect(res.statusCode).toBe(400)
      expect(reason(res)).toBe(code)
    }
  })

  it('runs the full lifecycle and keeps confidence null', async () => {
    const {accessToken, accountId} = await createVerifiedAccount('life')
    const created = await createClaim(accessToken)
    expect(created.claim).toMatchObject({state: 'observed', confidence: null, calibrationMethod: null, scope: 'personal'})
    expect(created.evidence).toHaveLength(1)
    expect(created.evidence[0]).toMatchObject({provenance: true, sourceKind: 'user_input'})
    expect(created.assessment).toMatchObject({outcome: 'eligible', confidence: null})
    const id = created.claim.id

    // Validation before incubation and promotion before validation refuse.
    expect((await post(accessToken, `${base}/${id}/validate`)).statusCode).toBe(409)
    expect((await post(accessToken, `${base}/${id}/promote`)).statusCode).toBe(409)
    const assessed = await post(accessToken, `${base}/${id}/assess`)
    expect(assessed.json().data.claim.state).toBe('incubating')
    expect((await post(accessToken, `${base}/${id}/validate`)).json().data.claim.state).toBe('validated')
    const canonical = await post(accessToken, `${base}/${id}/promote`)
    expect(canonical.json().data.claim).toMatchObject({state: 'canonical', canonicalByAccountId: accountId})
    expect(canonical.json().data.claim.canonicalAt).toBeTruthy()

    // Canonical is challengeable.
    const challenged = await post(accessToken, `${base}/${id}/challenge`)
    expect(challenged.json().data.claim.state).toBe('incubating')
    const events = await app.inject({method: 'GET', url: `${base}/${id}/events`, headers: auth(accessToken)})
    expect(events.json().data.items.map((e: any) => e.eventType)).toEqual([
      'claim.observed', 'claim.assessed', 'claim.validated', 'claim.canonical', 'claim.challenged',
    ])
    expect(JSON.stringify(events.json().data)).not.toContain('green tea')

    const list = await app.inject({method: 'GET', url: `${base}?scope=personal&state=incubating&limit=10`, headers: auth(accessToken)})
    expect(list.json().data).toMatchObject({limit: 10, total: 1})
    expect(list.json().data.items[0].id).toBe(id)
  })

  it('refuses conflicting validation and promotion, then supersedes honestly', async () => {
    const {accessToken} = await createVerifiedAccount('conflict')
    const first = await createClaim(accessToken)
    await toCanonical(accessToken, first.claim.id)
    const second = await createClaim(accessToken, {value: 'black', statement: 'I prefer black tea now'})
    const assessed = await post(accessToken, `${base}/${second.claim.id}/assess`)
    expect(assessed.json().data.assessment).toMatchObject({outcome: 'conflicting', conflictingClaimIds: [first.claim.id]})
    const refused = await post(accessToken, `${base}/${second.claim.id}/validate`)
    expect(refused.statusCode).toBe(409)
    expect(reason(refused)).toBe('ASSESSMENT_NOT_ELIGIBLE')

    // The owner supersedes the canonical claim with the incubating
    // replacement; the replacement then validates on its own.
    const superseded = await post(accessToken, `${base}/${first.claim.id}/supersede`, {supersedingClaimId: second.claim.id})
    expect(superseded.statusCode).toBe(200)
    expect(superseded.json().data.claim).toMatchObject({state: 'superseded', supersededByClaimId: second.claim.id})
    expect(superseded.json().data.relations).toHaveLength(1)
    expect((await post(accessToken, `${base}/${second.claim.id}/validate`)).statusCode).toBe(200)

    // Contradicting evidence then blocks promotion.
    const evidence = await post(accessToken, `${base}/${second.claim.id}/evidence`,
      {relation: 'contradicts', sourceKind: 'document', sourceId: 'diary-1'})
    expect(evidence.json().data.assessment.outcome).toBe('conflicting')
    // The validated claim reopened when the evidence landed.
    expect(evidence.json().data.claim.state).toBe('incubating')
    expect((await post(accessToken, `${base}/${second.claim.id}/promote`)).statusCode).toBe(409)
  })

  it('requires corroboration and never treats model inference as authoritative', async () => {
    const {accessToken} = await createVerifiedAccount('evidence')
    const factual = await createClaim(accessToken, {
      kind: 'public_factual', subject: 'library', predicate: 'opens', value: 'nine', statement: 'The library opens at nine',
      evidence: [{relation: 'supports', sourceKind: 'document', sourceId: 'notice'}],
    })
    await post(accessToken, `${base}/${factual.claim.id}/assess`)
    expect((await post(accessToken, `${base}/${factual.claim.id}/validate`)).statusCode).toBe(409)
    await post(accessToken, `${base}/${factual.claim.id}/evidence`, {relation: 'supports', sourceKind: 'api', sourceId: 'catalogue'})
    expect((await post(accessToken, `${base}/${factual.claim.id}/validate`)).statusCode).toBe(200)

    const inferred = await createClaim(accessToken, {
      kind: 'model_inference', subject: 'mornings', predicate: 'prefers', value: 'quiet', statement: 'Probably prefers quiet mornings',
    })
    expect(inferred.claim.state).toBe('hypothesised')
    expect(inferred.assessment.reasonCodes).toEqual(['MODEL_INFERENCE_NOT_AUTHORITATIVE'])
    await post(accessToken, `${base}/${inferred.claim.id}/assess`)
    expect((await post(accessToken, `${base}/${inferred.claim.id}/validate`)).statusCode).toBe(409)
    await post(accessToken, `${base}/${inferred.claim.id}/evidence`, {relation: 'supports', sourceKind: 'record', sourceId: 'journal'})
    expect((await post(accessToken, `${base}/${inferred.claim.id}/validate`)).statusCode).toBe(200)
  })

  it('quarantines, rejects and lazily expires with events', async () => {
    const {accessToken} = await createVerifiedAccount('states')
    const quarantined = await createClaim(accessToken, {subject: 'a'})
    expect((await post(accessToken, `${base}/${quarantined.claim.id}/quarantine`)).json().data.claim.state).toBe('quarantined')
    expect((await post(accessToken, `${base}/${quarantined.claim.id}/reject`)).json().data.claim.state).toBe('rejected')
    expect((await post(accessToken, `${base}/${quarantined.claim.id}/assess`)).statusCode).toBe(409)

    const expiring = await createClaim(accessToken, {subject: 'b', expiresAt: new Date(Date.now() - 1000).toISOString()})
    // Creation returns through a read, so lazy expiry has already persisted.
    expect(expiring.claim.state).toBe('expired')
    const events = await app.inject({method: 'GET', url: `${base}/${expiring.claim.id}/events`, headers: auth(accessToken)})
    expect(events.json().data.items.at(-1)).toMatchObject({eventType: 'claim.expired', actorType: 'system'})
  })

  it('keeps foreign and non-member claims invisible; members read and confirm', async () => {
    const owner = await createVerifiedAccount('owner')
    const member = await createVerifiedAccount('member')
    const outsider = await createVerifiedAccount('outside')
    const personal = await createClaim(owner.accessToken)
    expect((await app.inject({method: 'GET', url: `${base}/${personal.claim.id}`, headers: auth(outsider.accessToken)})).statusCode).toBe(404)
    expect((await post(outsider.accessToken, `${base}/${personal.claim.id}/assess`)).statusCode).toBe(404)

    const workspaceId = randomUUID()
    const now = new Date()
    await db.insertInto('greenfield_developer_organisations').values({
      organisation_id: workspaceId, slug: `knowledge-${workspaceId.slice(0, 8)}`, display_name: 'Knowledge workspace',
      status: 'ACTIVE', created_by_account_id: owner.accountId, created_at: now, updated_at: now,
    }).execute()
    for (const [accountId, role] of [[owner.accountId, 'OWNER'], [member.accountId, 'DEVELOPER']] as const) {
      await db.insertInto('greenfield_developer_organisation_memberships').values({
        membership_id: randomUUID(), organisation_id: workspaceId, account_id: accountId, role,
        state: 'ACTIVE', invited_by_account_id: null, created_at: now, updated_at: now,
      }).execute()
    }
    const shared = await createClaim(owner.accessToken, {
      scope: 'workspace', workspaceId, subject: 'release', predicate: 'day', value: 'friday', statement: 'Releases happen on Friday',
    })
    expect(shared.assessment.reasonCodes).toEqual(['WORKSPACE_CONFIRMATION_REQUIRED'])
    expect((await app.inject({method: 'GET', url: `${base}/${shared.claim.id}`, headers: auth(outsider.accessToken)})).statusCode).toBe(404)
    expect((await app.inject({method: 'GET', url: `${base}/${shared.claim.id}`, headers: auth(member.accessToken)})).statusCode).toBe(200)
    // Members confirm with evidence; lifecycle acts stay with the owner.
    const confirmed = await post(member.accessToken, `${base}/${shared.claim.id}/evidence`,
      {relation: 'supports', sourceKind: 'user_input'})
    expect(confirmed.json().data.assessment.outcome).toBe('eligible')
    expect(confirmed.json().data.evidence.at(-1).captureAuthority).toBe('workspace_member')
    expect((await post(member.accessToken, `${base}/${shared.claim.id}/assess`)).statusCode).toBe(403)
    expect((await app.inject({method: 'DELETE', url: `${base}/${shared.claim.id}`, headers: auth(member.accessToken)})).statusCode).toBe(403)
    // A non-member cannot create into the workspace either.
    expect((await post(outsider.accessToken, base, {
      scope: 'workspace', workspaceId, kind: 'user_preference', subject: 'x', predicate: 'y', value: 'z', polarity: 'affirm', statement: 'x',
    })).statusCode).toBe(404)
  })

  it('hard-deletes content, leaves a content-free event, and PostgreSQL guards transitions and audit', async () => {
    const {accessToken} = await createVerifiedAccount('delete')
    const created = await createClaim(accessToken, {statement: 'A private statement about green tea'})
    const id = created.claim.id
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await expect(client.query(`UPDATE intelligence_claims SET state = 'canonical' WHERE claim_id = $1`, [id])).rejects.toThrow()
      await expect(client.query(`UPDATE intelligence_claim_events SET event_type = 'claim.deleted' WHERE claim_id = $1`, [id])).rejects.toThrow()
      await expect(client.query(`DELETE FROM intelligence_claim_events WHERE claim_id = $1`, [id])).rejects.toThrow()
    } finally { await client.end() }

    expect((await app.inject({method: 'DELETE', url: `${base}/${id}`, headers: auth(accessToken)})).statusCode).toBe(200)
    expect((await app.inject({method: 'GET', url: `${base}/${id}`, headers: auth(accessToken)})).statusCode).toBe(404)
    expect(await db.selectFrom('intelligence_knowledge_evidence').selectAll().where('claim_id', '=', id).execute()).toEqual([])
    const events = await app.inject({method: 'GET', url: `${base}/${id}/events`, headers: auth(accessToken)})
    expect(events.statusCode).toBe(200)
    expect(events.json().data.items.at(-1).eventType).toBe('claim.deleted')
    expect(events.json().data.items.at(-1).claimHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(events.json().data)).not.toContain('private statement')
  })
  it('reopens validated and canonical claims on direct contradicting evidence, keeping the evidence', async () => {
    const {accessToken} = await createVerifiedAccount('reopen')
    const canonical = await createClaim(accessToken, {subject: 'canon'})
    await toCanonical(accessToken, canonical.claim.id)
    // Supporting evidence leaves trusted state alone.
    const supported = await post(accessToken, `${base}/${canonical.claim.id}/evidence`,
      {relation: 'supports', sourceKind: 'document', sourceId: 'notes-1'})
    expect(supported.json().data.claim.state).toBe('canonical')
    // Direct contradicting evidence, not the challenge route: the evidence
    // is kept and the claim reopens in the same act.
    const reopened = await post(accessToken, `${base}/${canonical.claim.id}/evidence`,
      {relation: 'contradicts', sourceKind: 'document', sourceId: 'diary-9', note: 'a private note'})
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json().data.claim.state).toBe('incubating')
    expect(reopened.json().data.assessment).toMatchObject({outcome: 'conflicting', contradicting: 1})
    expect(reopened.json().data.evidence.at(-1)).toMatchObject({relation: 'contradicts', sourceId: 'diary-9'})
    const events = await app.inject({method: 'GET', url: `${base}/${canonical.claim.id}/events`, headers: auth(accessToken)})
    expect(events.json().data.items.at(-1)).toMatchObject({
      eventType: 'claim.evidence_added', fromState: 'canonical', toState: 'incubating',
      reasonCodes: ['CONTRADICTING_EVIDENCE'],
    })
    expect(JSON.stringify(events.json().data)).not.toContain('private note')
    // State consumers agree: nothing canonical remains for this account.
    const trusted = await app.inject({method: 'GET', url: `${base}?state=canonical`, headers: auth(accessToken)})
    expect(trusted.json().data).toMatchObject({total: 0, items: []})
    // And it cannot re-validate while the conflict stands.
    expect((await post(accessToken, `${base}/${canonical.claim.id}/validate`)).statusCode).toBe(409)

    const validated = await createClaim(accessToken, {subject: 'valid'})
    await post(accessToken, `${base}/${validated.claim.id}/assess`)
    expect((await post(accessToken, `${base}/${validated.claim.id}/validate`)).json().data.claim.state).toBe('validated')
    const demoted = await post(accessToken, `${base}/${validated.claim.id}/evidence`,
      {relation: 'contradicts', sourceKind: 'record', sourceId: 'log-1'})
    expect(demoted.json().data.claim.state).toBe('incubating')
  })

  it('serialises evidence against promotion under the claim row lock', async () => {
    const {accessToken, accountId} = await createVerifiedAccount('race')
    const created = await createClaim(accessToken, {subject: 'locked'})
    const id = created.claim.id
    await post(accessToken, `${base}/${id}/assess`)
    await post(accessToken, `${base}/${id}/validate`)

    // Hold the claim row lock in another transaction, start a promotion,
    // and only once the promotion is provably waiting on a lock, commit
    // contradicting evidence from the locking transaction. A promotion that
    // assessed a row read outside its transaction would canonise past this
    // evidence; a locked re-read sees it and refuses.
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT claim_id FROM intelligence_claims WHERE claim_id = $1 FOR UPDATE`, [id])
      const promotion = post(accessToken, `${base}/${id}/promote`)
      let waiting = 0
      for (let attempt = 0; attempt < 100 && waiting === 0; attempt += 1) {
        const rows = await client.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()`)
        waiting = rows.rows[0].n
        if (waiting === 0) await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(waiting).toBeGreaterThan(0)
      const now = new Date()
      await client.query(
        `INSERT INTO intelligence_knowledge_evidence
           (evidence_id, claim_id, relation, source_kind, source_id, captured_at,
            captured_by_account_id, capture_authority, provenance, created_at)
         VALUES ($1, $2, 'contradicts', 'document', 'race-diary', $3, $4, 'owner', false, $3)`,
        [randomUUID(), id, now, accountId])
      await client.query('COMMIT')
      const refused = await promotion
      expect(refused.statusCode).toBe(409)
      expect(reason(refused)).toBe('ASSESSMENT_NOT_ELIGIBLE')
    } finally { await client.end() }
    // The evidence arrived outside the service, so the claim is still
    // validated until touched; assessment reopens it rather than reporting
    // a conflict on a trusted claim and leaving the state standing.
    const assessed = await post(accessToken, `${base}/${id}/assess`)
    expect(assessed.json().data.claim.state).toBe('incubating')
    expect(assessed.json().data.assessment.outcome).toBe('conflicting')

    // The same invariant through the API alone, whichever act lands first:
    // promotion then evidence demotes, evidence then promotion refuses.
    const second = await createClaim(accessToken, {subject: 'concurrent'})
    await post(accessToken, `${base}/${second.claim.id}/assess`)
    await post(accessToken, `${base}/${second.claim.id}/validate`)
    const [promoteRes, evidenceRes] = await Promise.all([
      post(accessToken, `${base}/${second.claim.id}/promote`),
      post(accessToken, `${base}/${second.claim.id}/evidence`,
        {relation: 'contradicts', sourceKind: 'document', sourceId: 'concurrent-diary'}),
    ])
    expect(evidenceRes.statusCode).toBe(200)
    expect([200, 409]).toContain(promoteRes.statusCode)
    const final = await app.inject({method: 'GET', url: `${base}/${second.claim.id}`, headers: auth(accessToken)})
    expect(final.json().data.claim.state).toBe('incubating')
    expect(final.json().data.assessment.contradicting).toBe(1)
  }, 60_000)

  it('expires due claims before list filtering, counting and pagination', async () => {
    const {accessToken} = await createVerifiedAccount('listexpiry')
    const due = await createClaim(accessToken, {subject: 'due'})
    const live = await createClaim(accessToken, {subject: 'live'})
    // Make it due without touching it through the API, so the list is the
    // first touch.
    await db.updateTable('intelligence_claims')
      .set({expires_at: new Date(Date.now() - 1000)})
      .where('claim_id', '=', due.claim.id).execute()
    const expired = await app.inject({method: 'GET', url: `${base}?state=expired`, headers: auth(accessToken)})
    expect(expired.json().data.total).toBe(1)
    expect(expired.json().data.items.map((c: any) => c.id)).toEqual([due.claim.id])
    const observed = await app.inject({method: 'GET', url: `${base}?state=observed`, headers: auth(accessToken)})
    expect(observed.json().data.total).toBe(1)
    expect(observed.json().data.items.map((c: any) => c.id)).toEqual([live.claim.id])
    const events = await app.inject({method: 'GET', url: `${base}/${due.claim.id}/events`, headers: auth(accessToken)})
    expect(events.json().data.items.at(-1)).toMatchObject({eventType: 'claim.expired', fromState: 'observed', toState: 'expired'})
  })

})
