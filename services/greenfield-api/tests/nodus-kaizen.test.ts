/**
 * NODUS-KAIZEN-01 — Kaizen capture/classify/propose/approve/apply.
 *
 * Unit tests run without a database (pure classifier + validation).
 * Integration tests run against a scratch Postgres (MODULA_TEST_DATABASE_URL)
 * with a fresh migration chain and a real booted server, using fake accounts
 * and fake texts only. No model call, no network, no real keys.
 */
import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  KAIZEN_ABSTENTION_THRESHOLD,
  classifyFriction,
  normalizeMemoryText,
  sanitizeKaizenJson,
  sha256Hex,
  signalKeyForEvent,
  validateFrictionEvent,
  type KaizenAccountState,
} from '../src/intelligence/kaizen/classify.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const baseState: KaizenAccountState = {
  activeMemoryIds: new Set(),
  memoryTopK: null,
  preferGlobalMemory: null,
  hasOpenTuningProposal: false,
  abstentionCount7d: 0,
  datasetSharing: false,
}

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4024',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_INVITE_ONLY: 'true',
    MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

describe('Nodus Kaizen pure classification', () => {
  it('validates a full correction event and rejects bad shapes', () => {
    const event = validateFrictionEvent({
      kind: 'correction',
      occurredAt: '2026-11-28T18:00:00.000Z',
      interactionId: '11111111-1111-4111-8111-111111111111',
      questionHash: 'a'.repeat(64),
      confidenceBand: 'low',
      missionId: '22222222-2222-4222-8222-222222222222',
      detail: {correctedText: 'My birthday is 3 May.', kind: 'personReference', scope: 'global'},
    })
    expect(event.kind).toBe('correction')
    expect(event.detail?.correctedText).toBe('My birthday is 3 May.')
    expect(() => validateFrictionEvent({kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', bogus: true})).toThrow(/Unknown friction event field/)
    expect(() => validateFrictionEvent({kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', detail: {prompt: 'secret'}})).toThrow(/Unknown friction detail field/)
    expect(() => validateFrictionEvent({kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', questionHash: 'not-a-hash'})).toThrow(/questionHash/)
    expect(() => validateFrictionEvent({kind: 'rating', occurredAt: '2026-11-28T18:00:00.000Z', rating: 'meh'})).toThrow(/rating/)
    expect(() => validateFrictionEvent({kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', detail: {correctedText: 'short'}})).toThrow(/8 to 200/)
    expect(() => validateFrictionEvent({kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', detail: {candidateText: 'I am working on Modula.', scope: 'conversation'}})).toThrow(/conversationId/)
    expect(() => validateFrictionEvent({kind: 'guidance_request', occurredAt: '2026-11-28T18:00:00.000Z', detail: {text: 'x'.repeat(401)}})).toThrow(/1 to 400/)
  })

  it('classifies a correction as a memory_add proposal with a stable signal key', () => {
    const event = validateFrictionEvent({
      kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z',
      detail: {correctedText: '  My   birthday is 3 May. ', kind: 'personReference', scope: 'global'},
    })
    const drafts = classifyFriction(event, baseState)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.kind).toBe('memory_add')
    expect(drafts[0]?.payload).toEqual({text: 'My birthday is 3 May.', kind: 'personReference', scope: 'global', conversationId: null})
    expect(drafts[0]?.signalKey).toBe(`memory:${sha256Hex('my birthday is 3 may.')}`)
    // Case/whitespace-insensitive: the same correction dedups to one proposal.
    const again = validateFrictionEvent({
      kind: 'correction', occurredAt: '2026-11-28T18:01:00.000Z',
      detail: {correctedText: 'MY BIRTHDAY IS 3 MAY.'},
    })
    expect(classifyFriction(again, baseState)[0]?.signalKey).toBe(drafts[0]?.signalKey)
    expect(normalizeMemoryText('  My   birthday is 3 May. ')).toBe('My birthday is 3 May.')
  })

  it('classifies a correction of a known memory as memory_correct', () => {
    const memoryId = '33333333-3333-4333-8333-333333333333'
    const event = validateFrictionEvent({
      kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z',
      detail: {correctedText: 'My birthday is 4 May.', correctsMemoryId: memoryId},
    })
    const drafts = classifyFriction(event, {...baseState, activeMemoryIds: new Set([memoryId])})
    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.kind).toBe('memory_correct')
    expect(drafts[0]?.supersedeScope).toBe(`memory:${memoryId}`)
    expect((drafts[0]?.payload as Record<string, unknown>).memoryId).toBe(memoryId)
  })

  it('files a dataset candidate only with sharing consent and an eligible class', () => {
    const shared = (privacyClass: string) => validateFrictionEvent({
      kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z', questionHash: 'b'.repeat(64),
      detail: {correctedText: 'The capital of France is Paris.', shareForTraining: true, privacyClass},
    })
    const drafts = classifyFriction(shared('public_data'), {...baseState, datasetSharing: true})
    expect(drafts.map(draft => draft.kind)).toEqual(['memory_add', 'dataset_candidate'])
    expect(drafts[1]?.payload).toMatchObject({privacyClass: 'public_data', questionHash: 'b'.repeat(64)})
    expect(drafts[1]?.signalKey).toBe(`dataset:${'b'.repeat(64)}`)
    // Sharing switch off: no dataset draft, memory draft only.
    expect(classifyFriction(shared('public_data'), baseState).map(draft => draft.kind)).toEqual(['memory_add'])
    // Personal class: no dataset draft, and the refusal is recorded.
    const personal = classifyFriction(shared('personal'), {...baseState, datasetSharing: true})
    expect(personal.map(draft => draft.kind)).toEqual(['memory_add'])
    expect(personal[0]?.evidence.datasetIneligibleReason).toMatch(/personal/)
    // No privacy class at all: also ineligible.
    const unclassed = validateFrictionEvent({
      kind: 'correction', occurredAt: '2026-11-28T18:00:00.000Z',
      detail: {correctedText: 'The capital of France is Paris.', shareForTraining: true},
    })
    const unclassedDrafts = classifyFriction(unclassed, {...baseState, datasetSharing: true})
    expect(unclassedDrafts).toHaveLength(1)
    expect(unclassedDrafts[0]?.evidence.datasetIneligibleReason).toMatch(/no privacy class/)
  })

  it('classifies a guidance request as a persona_guidance proposal', () => {
    const event = validateFrictionEvent({
      kind: 'guidance_request', occurredAt: '2026-11-28T18:00:00.000Z',
      detail: {text: 'Always answer briefly.'},
    })
    const drafts = classifyFriction(event, baseState)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.kind).toBe('persona_guidance')
    expect(drafts[0]?.supersedeScope).toBe('persona')
    expect(drafts[0]?.payload).toEqual({text: 'Always answer briefly.'})
  })

  it('proposes bounded retrieval tuning every 3rd abstention, then stops at the caps', () => {
    const abstention = validateFrictionEvent({kind: 'abstention', occurredAt: '2026-11-28T18:00:00.000Z'})
    expect(classifyFriction(abstention, {...baseState, abstentionCount7d: 2})).toEqual([])
    const third = classifyFriction(abstention, {...baseState, abstentionCount7d: 3})
    expect(third).toHaveLength(1)
    expect(third[0]?.kind).toBe('retrieval_tuning')
    expect(third[0]?.payload).toEqual({hintKey: 'memory_top_k', hintValue: 6})
    expect(third[0]?.summary).toMatch(/from 5 to 6/)
    // 4th and 5th: no proposal (only every 3rd).
    expect(classifyFriction(abstention, {...baseState, abstentionCount7d: 4})).toEqual([])
    // 6th: next step.
    expect(classifyFriction(abstention, {...baseState, abstentionCount7d: 6, memoryTopK: 6})[0]?.payload).toEqual({hintKey: 'memory_top_k', hintValue: 7})
    // TopK at cap: prefer_global_memory instead.
    const capped = classifyFriction(abstention, {...baseState, abstentionCount7d: 3, memoryTopK: 10})
    expect(capped[0]?.payload).toEqual({hintKey: 'prefer_global_memory', hintValue: true})
    // Both bounds reached: no proposal, the cluster just counts.
    expect(classifyFriction(abstention, {...baseState, abstentionCount7d: 3, memoryTopK: 10, preferGlobalMemory: true})).toEqual([])
    // An open tuning proposal blocks a new one.
    expect(classifyFriction(abstention, {...baseState, abstentionCount7d: 3, hasOpenTuningProposal: true})).toEqual([])
    expect(KAIZEN_ABSTENTION_THRESHOLD).toBe(3)
  })

  it('proposes nothing for bare wrong answers, bare ratings, or text-less repeats', () => {
    const wrong = validateFrictionEvent({kind: 'wrong_answer', occurredAt: '2026-11-28T18:00:00.000Z', rating: 'wrong'})
    expect(classifyFriction(wrong, baseState)).toEqual([])
    const rating = validateFrictionEvent({kind: 'rating', occurredAt: '2026-11-28T18:00:00.000Z', rating: 'hallucinated'})
    expect(classifyFriction(rating, baseState)).toEqual([])
    const good = validateFrictionEvent({kind: 'rating', occurredAt: '2026-11-28T18:00:00.000Z', rating: 'good'})
    expect(classifyFriction(good, baseState)).toEqual([])
    const repeat = validateFrictionEvent({kind: 'repeated_question', occurredAt: '2026-11-28T18:00:00.000Z', questionHash: 'c'.repeat(64)})
    expect(classifyFriction(repeat, baseState)).toEqual([])
    const repeatWithText = validateFrictionEvent({
      kind: 'repeated_question', occurredAt: '2026-11-28T18:00:00.000Z', questionHash: 'c'.repeat(64),
      detail: {candidateText: 'I prefer short answers.', kind: 'preference', scope: 'global'},
    })
    const drafts = classifyFriction(repeatWithText, baseState)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.kind).toBe('memory_add')
    expect(signalKeyForEvent(abstentionEvent())).toBe('abstention-cluster')
    function abstentionEvent() {
      return validateFrictionEvent({kind: 'abstention', occurredAt: '2026-11-28T18:00:00.000Z'})
    }
  })

  it('redacts secret-like keys from stored JSON', () => {
    expect(sanitizeKaizenJson({apiKey: 'fake-key', note: 'hello', nested: {password: 'fake-pass', keep: 1}})).toEqual({
      apiKey: '[redacted]',
      note: 'hello',
      nested: {password: '[redacted]', keep: 1},
    })
  })
})

describeIfDb('Nodus Kaizen integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string}
  }

  const auth = (token: string) => ({authorization: `Bearer ${token}`})

  async function enableSharing(token: string, patch: Record<string, boolean> = {frictionSharing: true}) {
    const res = await app.inject({method: 'PUT', url: '/v1/intelligence/nodus/kaizen/settings', headers: auth(token), payload: patch})
    expect(res.statusCode).toBe(200)
    return res.json().data
  }

  async function submit(token: string, events: unknown[]) {
    return app.inject({method: 'POST', url: '/v1/intelligence/nodus/kaizen/friction', headers: auth(token), payload: {events}})
  }

  beforeAll(async () => {
    Object.assign(process.env, configEnv())
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
  }, 120_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('runs the migration chain to tip 136', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('137')

    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    const tables = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'nodus_kaizen_%' ORDER BY table_name`)
    expect(tables.rows.map(row => row.table_name)).toEqual([
      'nodus_kaizen_dataset_candidates',
      'nodus_kaizen_friction_events',
      'nodus_kaizen_memories',
      'nodus_kaizen_persona_guidance',
      'nodus_kaizen_proposal_events',
      'nodus_kaizen_proposals',
      'nodus_kaizen_settings',
      'nodus_kaizen_tuning',
    ])
    await client.end()
  })

  it('defaults all sharing off and refuses friction until sharing is on', async () => {
    const account = await createVerifiedAccount('kaizen-off-')
    const settings = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/settings', headers: auth(account.accessToken)})
    expect(settings.statusCode).toBe(200)
    expect(settings.json().data).toEqual({frictionSharing: false, serverMemorySync: false, datasetSharing: false})
    const refused = await submit(account.accessToken, [{kind: 'rating', occurredAt: new Date().toISOString(), rating: 'wrong'}])
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.code).toBe('CONFLICT')
    expect(refused.json().error.message).toMatch(/friction sharing is off/)
    // Unknown settings fields are rejected.
    const bad = await app.inject({method: 'PUT', url: '/v1/intelligence/nodus/kaizen/settings', headers: auth(account.accessToken), payload: {shareEverything: true}})
    expect(bad.statusCode).toBe(400)
    // Unauthenticated reads fail.
    const anon = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/settings'})
    expect(anon.statusCode).toBe(401)
  })

  it('creates one proposal per correction and absorbs repeats into it', async () => {
    const account = await createVerifiedAccount('kaizen-dedup-')
    await enableSharing(account.accessToken)
    const correction = {kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My birthday is 3 May.', kind: 'personReference', scope: 'global'}}
    const first = await submit(account.accessToken, [correction])
    expect(first.statusCode).toBe(201)
    expect(first.json().data.events).toHaveLength(1)
    expect(first.json().data.proposals).toHaveLength(1)
    const proposalId = first.json().data.proposals[0].id
    expect(first.json().data.proposals[0].kind).toBe('memory_add')
    expect(first.json().data.proposals[0].status).toBe('pending')
    const second = await submit(account.accessToken, [{...correction, occurredAt: new Date().toISOString()}])
    expect(second.statusCode).toBe(201)
    expect(second.json().data.proposals).toHaveLength(1)
    expect(second.json().data.proposals[0].id).toBe(proposalId)
    expect(second.json().data.proposals[0].occurrenceCount).toBe(2)
    const detail = await app.inject({method: 'GET', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}`, headers: auth(account.accessToken)})
    expect(detail.statusCode).toBe(200)
    expect(detail.json().data.evidence.frictionEventIds).toHaveLength(2)
    const list = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/proposals?status=pending', headers: auth(account.accessToken)})
    expect(list.json().data.total).toBe(1)
  })

  it('approves a memory proposal on-device only when sync is off, and mirrors it when sync is on', async () => {
    const account = await createVerifiedAccount('kaizen-sync-')
    await enableSharing(account.accessToken)
    const correction = {kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My favourite colour is teal.', kind: 'preference', scope: 'global'}}
    const first = await submit(account.accessToken, [correction])
    const proposalId = first.json().data.proposals[0].id
    const approved = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/approve`, headers: auth(account.accessToken)})
    expect(approved.statusCode).toBe(200)
    expect(approved.json().data.proposal.status).toBe('applied')
    expect(approved.json().data.appliedEffect).toMatchObject({appliedOn: 'device', storedOnServer: false})
    // No server memory row: sync is off, the text stays on-device.
    const memoriesOff = await db.selectFrom('nodus_kaizen_memories').selectAll().where('account_id', '=', account.accountId).execute()
    expect(memoriesOff).toHaveLength(0)
    let applied = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/applied', headers: auth(account.accessToken)})
    expect(applied.json().data.memories).toHaveLength(0)

    await enableSharing(account.accessToken, {serverMemorySync: true})
    const second = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My dog is called Biscuit.', kind: 'generalFact', scope: 'global'}}])
    const secondId = second.json().data.proposals[0].id
    const approved2 = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${secondId}/approve`, headers: auth(account.accessToken)})
    expect(approved2.json().data.appliedEffect).toMatchObject({appliedOn: 'server', storedOnServer: true})
    applied = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/applied', headers: auth(account.accessToken)})
    expect(applied.json().data.memories).toHaveLength(1)
    expect(applied.json().data.memories[0].text).toBe('My dog is called Biscuit.')
    // Re-approving an applied proposal conflicts.
    const again = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${secondId}/approve`, headers: auth(account.accessToken)})
    expect(again.statusCode).toBe(409)
  })

  it('corrects an active memory and supersedes the old wording', async () => {
    const account = await createVerifiedAccount('kaizen-correct-')
    await enableSharing(account.accessToken, {frictionSharing: true, serverMemorySync: true})
    const first = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My birthday is 3 May.', kind: 'personReference', scope: 'global'}}])
    const firstId = first.json().data.proposals[0].id
    await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${firstId}/approve`, headers: auth(account.accessToken)})
    const memory = await db.selectFrom('nodus_kaizen_memories').selectAll().where('account_id', '=', account.accountId).where('active', '=', true).executeTakeFirstOrThrow()
    const fix = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My birthday is 4 May.', kind: 'personReference', scope: 'global', correctsMemoryId: memory.memory_id}}])
    expect(fix.json().data.proposals).toHaveLength(1)
    expect(fix.json().data.proposals[0].kind).toBe('memory_correct')
    const fixId = fix.json().data.proposals[0].id
    await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${fixId}/approve`, headers: auth(account.accessToken)})
    const active = await db.selectFrom('nodus_kaizen_memories').selectAll().where('account_id', '=', account.accountId).where('active', '=', true).execute()
    expect(active).toHaveLength(1)
    expect(active[0]?.text).toBe('My birthday is 4 May.')
    const old = await db.selectFrom('nodus_kaizen_memories').selectAll().where('memory_id', '=', memory.memory_id).executeTakeFirstOrThrow()
    expect(old.active).toBe(false)
    expect(old.superseded_by).toBe(active[0]?.memory_id)
  })

  it('activates one persona guidance at a time and versions it', async () => {
    const account = await createVerifiedAccount('kaizen-persona-')
    await enableSharing(account.accessToken, {frictionSharing: true, serverMemorySync: true})
    const first = await submit(account.accessToken, [{kind: 'guidance_request', occurredAt: new Date().toISOString(), detail: {text: 'Always answer briefly.'}}])
    const firstId = first.json().data.proposals[0].id
    expect(first.json().data.proposals[0].kind).toBe('persona_guidance')
    await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${firstId}/approve`, headers: auth(account.accessToken)})
    let applied = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/applied', headers: auth(account.accessToken)})
    expect(applied.json().data.personaGuidance).toMatchObject({text: 'Always answer briefly.', version: 1})
    const second = await submit(account.accessToken, [{kind: 'guidance_request', occurredAt: new Date().toISOString(), detail: {text: 'Always explain like I am five.'}}])
    const secondId = second.json().data.proposals[0].id
    await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${secondId}/approve`, headers: auth(account.accessToken)})
    applied = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/applied', headers: auth(account.accessToken)})
    expect(applied.json().data.personaGuidance).toMatchObject({text: 'Always explain like I am five.', version: 2})
    const rows = await db.selectFrom('nodus_kaizen_persona_guidance').selectAll().where('account_id', '=', account.accountId).where('active', '=', true).execute()
    expect(rows).toHaveLength(1)
  })

  it('proposes tuning on the 3rd abstention and applies the bounded step', async () => {
    const account = await createVerifiedAccount('kaizen-tuning-')
    await enableSharing(account.accessToken)
    const abstain = () => submit(account.accessToken, [{kind: 'abstention', occurredAt: new Date().toISOString()}])
    expect((await abstain()).json().data.proposals).toHaveLength(0)
    expect((await abstain()).json().data.proposals).toHaveLength(0)
    const third = await abstain()
    expect(third.json().data.proposals).toHaveLength(1)
    expect(third.json().data.proposals[0].kind).toBe('retrieval_tuning')
    expect(third.json().data.proposals[0].payload).toEqual({hintKey: 'memory_top_k', hintValue: 6})
    const proposalId = third.json().data.proposals[0].id
    const approved = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/approve`, headers: auth(account.accessToken)})
    expect(approved.json().data.appliedEffect).toMatchObject({hintKey: 'memory_top_k', hintValue: 6})
    const applied = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/applied', headers: auth(account.accessToken)})
    expect(applied.json().data.tuning.memoryTopK).toBe(6)
    expect(applied.json().data.tuning.preferGlobalMemory).toBe(false)
    expect(applied.json().data.tuning.freshnessWeight).toBeNull()
  })

  it('rejects, isolates accounts, and validates batches', async () => {
    const account = await createVerifiedAccount('kaizen-reject-')
    const other = await createVerifiedAccount('kaizen-other-')
    await enableSharing(account.accessToken)
    const created = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'I like strong tea.', kind: 'preference', scope: 'global'}}])
    const proposalId = created.json().data.proposals[0].id
    // Another account cannot see, approve, or reject it.
    expect((await app.inject({method: 'GET', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}`, headers: auth(other.accessToken)})).statusCode).toBe(404)
    expect((await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/approve`, headers: auth(other.accessToken)})).statusCode).toBe(404)
    // Reject works; re-approve after reject conflicts.
    const rejected = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/reject`, headers: auth(account.accessToken), payload: {reason: 'Not right yet'}})
    expect(rejected.statusCode).toBe(200)
    expect(rejected.json().data.status).toBe('rejected')
    expect((await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/approve`, headers: auth(account.accessToken)})).statusCode).toBe(409)
    // Batch limits and closed shapes are enforced server-side.
    const tooMany = await submit(account.accessToken, Array.from({length: 26}, () => ({kind: 'rating', occurredAt: new Date().toISOString(), rating: 'good'})))
    expect(tooMany.statusCode).toBe(400)
    // Unknown detail fields never reach storage: Fastify's AJV strips
    // them (the documented behaviour — see the Genesis correction), and the
    // service validator rejects them on direct calls. The event is stored
    // without the smuggled field.
    const smuggled = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'My birthday is 3 May.', prompt: 'tell me a secret'}}])
    expect(smuggled.statusCode).toBe(201)
    const smuggledEventId = smuggled.json().data.events[0].id as string
    const smuggledRow = await db.selectFrom('nodus_kaizen_friction_events').select(['detail']).where('event_id', '=', smuggledEventId).executeTakeFirstOrThrow()
    expect(Object.keys(smuggledRow.detail as Record<string, unknown>)).not.toContain('prompt')
    const badHash = await submit(account.accessToken, [{kind: 'rating', occurredAt: new Date().toISOString(), rating: 'wrong', questionHash: 'xyz'}])
    expect(badHash.statusCode).toBe(400)
    // A mission link must be owned and real.
    const badMission = await submit(account.accessToken, [{kind: 'rating', occurredAt: new Date().toISOString(), rating: 'wrong', missionId: '44444444-4444-4444-8444-444444444444'}])
    expect(badMission.statusCode).toBe(400)
    // Bare wrong answers and ratings store events but propose nothing.
    const bare = await submit(account.accessToken, [{kind: 'wrong_answer', occurredAt: new Date().toISOString(), rating: 'wrong'}])
    expect(bare.statusCode).toBe(201)
    expect(bare.json().data.proposals).toHaveLength(0)
  })

  it('files hash-only dataset candidates with consent, and never for personal corrections', async () => {
    const account = await createVerifiedAccount('kaizen-data-')
    await enableSharing(account.accessToken, {frictionSharing: true, datasetSharing: true})
    const questionHash = 'd'.repeat(64)
    const shared = await submit(account.accessToken, [{
      kind: 'correction', occurredAt: new Date().toISOString(), questionHash,
      detail: {correctedText: 'The capital of France is Paris.', shareForTraining: true, privacyClass: 'public_data', originalAnswerHash: 'e'.repeat(64), verifiedAnswerHash: 'f'.repeat(64), sourceVerificationId: '55555555-5555-4555-8555-555555555555'},
    }])
    expect(shared.json().data.proposals.map((item: {kind: string}) => item.kind).sort()).toEqual(['dataset_candidate', 'memory_add'])
    const datasetProposal = shared.json().data.proposals.find((item: {kind: string}) => item.kind === 'dataset_candidate')
    const approved = await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${datasetProposal.id}/approve`, headers: auth(account.accessToken)})
    expect(approved.json().data.appliedEffect).toMatchObject({status: 'pending_review'})
    const candidates = await app.inject({method: 'GET', url: '/v1/intelligence/nodus/kaizen/dataset-candidates', headers: auth(account.accessToken)})
    expect(candidates.json().data.total).toBe(1)
    const candidate = candidates.json().data.candidates[0]
    expect(candidate.questionHash).toBe(questionHash)
    expect(candidate.status).toBe('pending_review')
    expect(Object.keys(candidate).sort()).not.toContain('text')
    // No text anywhere in the filed row.
    const row = await db.selectFrom('nodus_kaizen_dataset_candidates').selectAll().where('account_id', '=', account.accountId).executeTakeFirstOrThrow()
    expect(JSON.stringify(row)).not.toContain('Paris')
    // A personal correction is never filed, even with shareForTraining.
    const personal = await submit(account.accessToken, [{
      kind: 'correction', occurredAt: new Date().toISOString(),
      detail: {correctedText: 'My medical note is private.', shareForTraining: true, privacyClass: 'personal'},
    }])
    expect(personal.json().data.proposals.map((item: {kind: string}) => item.kind)).toEqual(['memory_add'])
    expect(personal.json().data.proposals[0].evidence.datasetIneligibleReason).toMatch(/personal/)
  })

  it('keeps the proposal audit append-only', async () => {
    const account = await createVerifiedAccount('kaizen-audit-')
    await enableSharing(account.accessToken)
    const created = await submit(account.accessToken, [{kind: 'correction', occurredAt: new Date().toISOString(), detail: {correctedText: 'I like strong tea.', kind: 'preference', scope: 'global'}}])
    const proposalId = created.json().data.proposals[0].id
    await app.inject({method: 'POST', url: `/v1/intelligence/nodus/kaizen/proposals/${proposalId}/reject`, headers: auth(account.accessToken)})
    const events = await db.selectFrom('nodus_kaizen_proposal_events').select(['event_type']).where('proposal_id', '=', proposalId).orderBy('created_at').execute()
    expect(events.map(row => row.event_type)).toEqual(['proposed', 'rejected'])
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    await expect(client.query(`UPDATE nodus_kaizen_proposal_events SET event_type = 'approved' WHERE proposal_id = $1`, [proposalId])).rejects.toThrow(/append-only/)
    await client.end()
  })
})
