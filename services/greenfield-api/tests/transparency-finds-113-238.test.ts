import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  buildAccountExportManifest,
  canonicalJson,
  sectionSha256,
} from '../src/domains/account-export/manifest.js'
import {uuidv7} from '../src/lib/uuidv7.js'

/**
 * Finds 113 (export manifest) and 238 (identity standing), read-only and
 * with no migration. The manifest tests are pure; the standing tests run
 * against a disposable database and prove the privacy line in both
 * directions: your own decisions are listed, and a reporter, a report
 * text, a reviewer, a dismissed report and another person's decision
 * never are.
 */

describe('find 113 export manifest', () => {
  const payload = () => ({
    format: 'modula.account-export.v1',
    exportedAt: '2026-12-16T13:00:00.000Z',
    accountId: 'account-1',
    posts: [{id: 'p1', text: 'hello'}, {id: 'p2', text: 'world'}],
    account: {primaryHandle: 'someone', status: 'active'},
    moliboo: null,
    counts: {posts: 2},
    truncated: {posts: true, comments: false},
  })

  it('lists every data section present, and no metadata or absent section', () => {
    const manifest = buildAccountExportManifest(payload())
    expect(manifest.sections.map(section => section.name)).toEqual(['account', 'moliboo', 'posts'])
    expect(manifest.sections.find(section => section.name === 'posts')).toMatchObject({itemCount: 2, truncated: true})
    expect(manifest.sections.find(section => section.name === 'account')).toMatchObject({itemCount: null, truncated: false})
    expect(manifest.exportFormat).toBe('modula.account-export.v1')
    expect(manifest.checksumAlgorithm).toBe('sha256')
    expect(manifest.excluded).toContain('password hashes')
    expect(manifest.excluded.join(' ')).toContain('tokens')
    expect(manifest.readme).toContain('not a signature')
  })

  it('flags a section truncated for every real export truncation key', () => {
    // The exact keys written by service.ts take() and moliboo-data.ts
    // section(). Nested finance and Moliboo lists have no top-level
    // section of their own, so each key alone must flag its parent --
    // and only its parent.
    const nested = {
      finance: [
        'financeEntries',
        'financeInvoices',
        'financeInvoiceLines',
        'financeInvoicePayments',
      ],
      molibooData: [
        'molibooCareActions',
        'molibooInventory',
        'molibooUserOutfits',
        'molibooEquipped',
        'molibooActiveBuffs',
        'molibooEvents',
        'molibooQuestProgress',
        'molibooFriendship',
        'molibooCreatorCharacters',
        'molibooMarketplaceAdoptions',
        'molibooMarketplaceEditionCopies',
        'molibooMarketplaceAccessoryOwnership',
        'molibooMarketplaceCertificates',
        'molibooMarketplaceTransfers',
      ],
    }
    const base = {
      format: 'modula.account-export.v1',
      exportedAt: '2026-12-16T13:00:00.000Z',
      posts: [],
      finance: {settings: null, entries: [], invoices: [], invoiceLines: [], invoicePayments: []},
      molibooData: {careActions: [], inventory: []},
    }
    for (const [section, keys] of Object.entries(nested)) {
      for (const key of keys) {
        const manifest = buildAccountExportManifest({...base, truncated: {[key]: true}})
        expect(manifest.sections.find(s => s.name === section)?.truncated, key).toBe(true)
        expect(manifest.sections.filter(s => s.name !== section).every(s => !s.truncated), key).toBe(true)
      }
    }
    // No nested flag set means no parent is reported truncated.
    const complete = buildAccountExportManifest({
      ...base,
      truncated: {financeEntries: false, molibooCareActions: false},
    })
    expect(complete.sections.every(s => !s.truncated)).toBe(true)

    for (const key of ['profiles', 'posts', 'comments', 'messages', 'attachments', 'records']) {
      const manifest = buildAccountExportManifest({
        format: base.format,
        exportedAt: base.exportedAt,
        [key]: [],
        truncated: {[key]: true},
      })
      expect(manifest.sections.find(s => s.name === key)?.truncated, key).toBe(true)
    }
  })

  it('canonicalises keys in the UTF-16 code unit order the manifest states', () => {
    // U+10000 is the larger code point, but its first UTF-16 code unit
    // (the D800 high surrogate) sorts before U+E000 in JavaScript string
    // order, so an independent verifier must follow the stated form.
    expect(canonicalJson({'\uE000': 1, '\u{10000}': 2})).toBe('{"\u{10000}":2,"\uE000":1}')
    const stated = buildAccountExportManifest(payload()).canonicalisation
    expect(stated).toContain('UTF-16 code unit (JavaScript string order)')
    expect(stated).not.toContain('code point')
  })

  it('checksums are stable across key order and change with the data', () => {
    expect(canonicalJson({b: 1, a: {d: [2], c: null}})).toBe(canonicalJson({a: {c: null, d: [2]}, b: 1}))
    expect(canonicalJson({a: undefined, b: 1})).toBe('{"b":1}')
    expect(canonicalJson([undefined])).toBe('[null]')
    const before = buildAccountExportManifest(payload()).sections.find(s => s.name === 'posts')!.sha256
    const changed = payload()
    changed.posts = [{id: 'p1', text: 'edited'}, {id: 'p2', text: 'world'}]
    expect(buildAccountExportManifest(changed).sections.find(s => s.name === 'posts')!.sha256).not.toBe(before)
    expect(before).toBe(sectionSha256(payload().posts))
    expect(before).toMatch(/^[0-9a-f]{64}$/)
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describeIfDb('find 238 identity standing', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const mail = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId).where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const code = String(mail.text_body).match(/\b\d{6,8}\b/)![0]
    const verify = await app.inject({
      method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    const actor = await db.selectFrom('actors').select('id')
      .where('account_id', '=', accountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken: login.json().data.accessToken as string}
  }

  async function decide(input: {
    reporterActorId: string
    targetType: string
    targetId: string
    actionType: string
    at: Date
  }) {
    const reportId = randomUUID()
    await db.insertInto('reports').values({
      id: reportId,
      reporter_actor_id: input.reporterActorId,
      target_type: input.targetType as any,
      target_id: input.targetId,
      category: 'spam' as any,
      details: 'SECRET REPORT TEXT',
      status: 'resolved' as any,
      evidence_refs: jsonb([]),
      reviewed_by_actor_id: input.reporterActorId,
      reviewed_at: input.at,
      resolution: 'SECRET REVIEWER NOTE',
      on_behalf_of_actor_id: null,
      created_at: input.at,
      updated_at: input.at,
      deleted_at: null,
      version: 2,
    }).execute()
    await db.insertInto('moderation_actions').values({
      id: randomUUID(), report_id: reportId, actor_id: input.reporterActorId,
      action_type: input.actionType, metadata: jsonb({note: 'SECRET REVIEWER NOTE'}),
      created_at: input.at, updated_at: input.at,
    }).execute()
    return reportId
  }

  let owner: Awaited<ReturnType<typeof createVerifiedAccount>>
  let other: Awaited<ReturnType<typeof createVerifiedAccount>>
  let ownerPostId: string

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4031'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4031'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    owner = await createVerifiedAccount('standing-owner-')
    other = await createVerifiedAccount('standing-other-')

    ownerPostId = uuidv7()
    await db.insertInto('posts').values({
      id: ownerPostId, author_actor_id: owner.actorId, kind: 'text', text: 'removed post',
      feed: 'following', audience: 'public', reply_permission: 'everyone', deleted_at: new Date(),
    }).execute()
    const otherPostId = uuidv7()
    await db.insertInto('posts').values({
      id: otherPostId, author_actor_id: other.actorId, kind: 'text', text: 'other post',
      feed: 'following', audience: 'public', reply_permission: 'everyone',
    }).execute()

    // A removal of the owner's (now deleted) post, a warning on the same
    // identity, a dismissed-style no_action that must never surface, a
    // decision against the other person, and an unverifiable message
    // target that is outside the named coverage.
    await decide({reporterActorId: other.actorId, targetType: 'post', targetId: ownerPostId, actionType: 'content_removed', at: new Date('2026-12-10T10:00:00Z')})
    await decide({reporterActorId: other.actorId, targetType: 'post', targetId: ownerPostId, actionType: 'warning_recorded', at: new Date('2026-12-11T10:00:00Z')})
    await decide({reporterActorId: other.actorId, targetType: 'post', targetId: ownerPostId, actionType: 'no_action', at: new Date('2026-12-12T10:00:00Z')})
    await decide({reporterActorId: owner.actorId, targetType: 'post', targetId: otherPostId, actionType: 'content_removed', at: new Date('2026-12-12T11:00:00Z')})
    await decide({reporterActorId: other.actorId, targetType: 'message', targetId: randomUUID(), actionType: 'warning_recorded', at: new Date('2026-12-12T12:00:00Z')})
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  const standing = (token?: string, query = '') => app.inject({
    method: 'GET', url: `/v1/me/standing${query}`,
    headers: token ? {authorization: `Bearer ${token}`} : {},
  })

  it('lists only this identity decisions, with no reporter, text, reviewer or note', async () => {
    const response = await standing(owner.accessToken)
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.summary).toEqual({warnings: 1, contentRemoved: 1})
    expect(data.decisions.map((d: any) => d.kind)).toEqual(['warning_recorded', 'content_removed'])
    expect(data.decisions[1]).toMatchObject({targetType: 'post', targetId: ownerPostId, category: 'spam'})
    expect(data.decisions[1].effect).toContain('removed or hidden')
    expect(data.appeal.available).toBe(false)
    expect(data.coveredTargetTypes).toContain('post')
    const raw = response.body
    expect(raw).not.toContain('SECRET')
    expect(raw).not.toContain(other.actorId)
    expect(raw).not.toContain('reporter')
  })

  it('another identity sees only their own, and signed-out sees nothing', async () => {
    const theirs = await standing(other.accessToken)
    expect(theirs.json().data.summary).toEqual({warnings: 0, contentRemoved: 1})
    expect(theirs.body).not.toContain(ownerPostId)
    expect((await standing()).statusCode).toBeGreaterThanOrEqual(400)
  })

  it('pages with a cursor and rejects a bad one', async () => {
    const first = await standing(owner.accessToken, '?limit=1')
    expect(first.json().data.decisions).toHaveLength(1)
    const cursor = first.json().data.nextCursor
    expect(cursor).toBeTruthy()
    const second = await standing(owner.accessToken, `?limit=1&cursor=${encodeURIComponent(cursor)}`)
    expect(second.json().data.decisions).toHaveLength(1)
    expect(second.json().data.decisions[0].decisionId).not.toBe(first.json().data.decisions[0].decisionId)
    expect((await standing(owner.accessToken, '?cursor=nonsense')).statusCode).toBe(400)
    expect((await standing(owner.accessToken, '?limit=0')).statusCode).toBe(400)
  })
})
