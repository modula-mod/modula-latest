import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const adminHandle = `f837${randomUUID().slice(0, 8)}`

/**
 * Finds 837 (typed safety-report forms), 839 (community composer
 * preflight) and 897 (deleted pinned-reply cleanup), no migration.
 */
describeIfDb('finds 837/839/897', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}
  let admin: User, owner: User, member: User, outsider: User
  let suffix = ''

  const call = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, payload: payload as any})

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4067'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4067'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-f837-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    admin = await createVerifiedUser(adminHandle, 'Admin')
    owner = await createVerifiedUser(`fown${suffix}`.slice(0, 20), 'Owner')
    member = await createVerifiedUser(`fmem${suffix}`.slice(0, 20), 'Member')
    outsider = await createVerifiedUser(`fout${suffix}`.slice(0, 20), 'Outsider')
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('837: server serves versioned typed forms, validates answers, stores and sorts them', async () => {
    const forms = await call(member, 'GET', '/v1/reports/forms')
    expect(forms.statusCode, forms.body).toBe(200)
    const data = forms.json().data
    expect(data.version).toBe(1)
    expect(data.forms.map((form: any) => form.category)).toEqual(
      ['spam', 'harassment', 'impersonation', 'illegal-content', 'privacy', 'other'])
    expect(data.unavailable).toContain('private-security-report-route')
    const harassment = data.forms.find((form: any) => form.category === 'harassment')
    expect(harassment.fields.map((field: any) => field.id)).toEqual(['kind', 'directedAt', 'ongoing'])
    expect((await app.inject({method: 'GET', url: '/v1/reports/forms'})).statusCode).toBe(401)

    const post = await call(owner, 'POST', '/v1/posts', {text: 'a post to report'})
    expect(post.statusCode, post.body).toBe(201)
    const postId = post.json().data.id
    const report = (payload: unknown) => call(member, 'POST', '/v1/reports', payload)
    const base = {targetType: 'post', targetId: postId, category: 'harassment'}

    // Every malformed typed submission is refused before a row exists.
    for (const form of [
      {version: 2, answers: {kind: 'threats', directedAt: 'me'}},
      {version: 1, answers: {kind: 'threats'}},
      {version: 1, answers: {kind: 'not-a-choice', directedAt: 'me'}},
      {version: 1, answers: {kind: 'threats', directedAt: 'me', ongoing: 'yes'}},
      {version: 1, answers: {kind: 'threats', directedAt: 'me', smuggled: 'x'}},
      // A spam answer shape cannot ride on a harassment report.
      {version: 1, answers: {kind: 'scam', seenRepeatedly: true}},
      {version: 1, answers: {kind: 'threats', directedAt: 'me'}, extra: true},
    ]) {
      expect((await report({...base, form})).statusCode, JSON.stringify(form)).toBe(400)
    }
    expect(await db.selectFrom('reports').select('id').where('target_id', '=', postId).execute()).toHaveLength(0)

    const typed = await report({...base, details: 'see the post', form: {version: 1, answers: {kind: 'threats', directedAt: 'me', ongoing: true}}})
    expect(typed.statusCode, typed.body).toBe(201)
    expect(typed.json().data.form).toEqual({version: 1, answers: {kind: 'threats', directedAt: 'me', ongoing: true}})

    // Existing clients: no form stays valid and reads back null.
    const plain = await report({targetType: 'post', targetId: postId, category: 'spam'})
    expect(plain.statusCode, plain.body).toBe(201)
    expect(plain.json().data.form).toBeNull()

    const mine = await call(member, 'GET', '/v1/reports/me')
    const mineTyped = mine.json().data.items.find((item: any) => item.id === typed.json().data.id)
    expect(mineTyped.form.answers.kind).toBe('threats')

    // The queue reads one category at a time, with the answers.
    const queue = await call(admin, 'GET', '/v1/admin/moderation/reports?category=harassment&status=open')
    expect(queue.statusCode, queue.body).toBe(200)
    const queued = queue.json().data.items.find((item: any) => item.id === typed.json().data.id)
    expect(queued.form).toEqual({version: 1, answers: {kind: 'threats', directedAt: 'me', ongoing: true}})
    expect(queue.json().data.items.some((item: any) => item.id === plain.json().data.id)).toBe(false)
    expect((await call(admin, 'GET', '/v1/admin/moderation/reports?category=nope')).statusCode).toBe(400)
    expect((await call(member, 'GET', '/v1/admin/moderation/reports?category=harassment')).statusCode).toBe(403)

    // Answers are not copied into the audit log.
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'moderation.report.created').where('resource_id', '=', typed.json().data.id).execute()
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0])).not.toContain('threats')
  })

  it('839: preflight re-evaluates community rules without storing the draft or leaking words', async () => {
    const created = await call(owner, 'POST', '/v1/communities', {
      slug: `preflight-${suffix}`, name: 'Preflight', description: 'Rules.', category: 'Technology',
      visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id
    expect((await call(member, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)
    const settings = await call(owner, 'GET', `/v1/communities/${communityId}/settings`)
    const patched = await call(owner, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: settings.json().data.settings.version,
      blockedWords: ['quixoticban'], allowAttachments: false,
    })
    expect(patched.statusCode, patched.body).toBe(200)
    const settingsVersion = patched.json().data.settings.version
    const preflight = (user: User, payload: unknown) => call(user, 'POST', `/v1/communities/${communityId}/posts/preflight`, payload)
    const codes = (res: any) => res.json().data.issues.map((issue: any) => issue.code)

    const clean = await preflight(member, {text: 'a perfectly fine post'})
    expect(clean.statusCode, clean.body).toBe(200)
    expect(clean.json().data).toMatchObject({communityId, canPost: true, issues: [], settingsVersion, draftStored: false})

    const blocked = await preflight(member, {text: 'this has QUIXOTICBAN in it', attachmentCount: 2})
    expect(codes(blocked)).toEqual(['attachments-disabled', 'blocked-word'])
    expect(blocked.json().data.canPost).toBe(false)
    // The word list and the matched word are never returned.
    expect(blocked.body.toLowerCase()).not.toContain('quixoticban')

    expect(codes(await preflight(member, {text: '   '}))).toEqual(['empty-post'])
    expect(codes(await preflight(member, {text: 'x'.repeat(5001)}))).toEqual(['text-too-long'])
    expect(codes(await preflight(member, {text: 'hi', attachmentCount: 11})))
      .toEqual(['too-many-attachments', 'attachments-disabled'])

    // A non-member gets eligibility alone, never a content-rule oracle.
    const outsiderAnswer = await preflight(outsider, {text: 'quixoticban', attachmentCount: 99})
    expect(codes(outsiderAnswer)).toEqual(['membership-required'])
    expect(outsiderAnswer.body.toLowerCase()).not.toContain('quixoticban')

    // Nothing was stored: no post, no audit row naming the draft.
    expect(await db.selectFrom('posts').select('id').where('community_id', '=', communityId).execute()).toHaveLength(0)

    // Creation still enforces the same rules itself, and a clean
    // preflight really can post.
    expect((await call(member, 'POST', `/v1/communities/${communityId}/posts`, {text: 'quixoticban again'})).statusCode).toBe(400)
    expect((await call(member, 'POST', `/v1/communities/${communityId}/posts`, {text: 'a perfectly fine post'})).statusCode).toBe(201)

    // Moderators-only and private communities.
    const current = await call(owner, 'GET', `/v1/communities/${communityId}/settings`)
    expect((await call(owner, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: current.json().data.settings.version, postingPolicy: 'moderators',
    })).statusCode).toBe(200)
    expect(codes(await preflight(member, {text: 'quixoticban'}))).toEqual(['posting-restricted'])
    expect(codes(await preflight(owner, {text: 'fine'}))).toEqual([])

    const priv = await call(owner, 'POST', '/v1/communities', {
      slug: `preflight-private-${suffix}`, name: 'Private Preflight', description: 'Hidden.', category: 'Technology',
      visibility: 'private',
    })
    expect(priv.statusCode, priv.body).toBe(201)
    const privateId = priv.json().data.community.id
    expect((await call(outsider, 'POST', `/v1/communities/${privateId}/posts/preflight`, {text: 'hi'})).statusCode).toBe(404)
    expect((await call(member, 'POST', `/v1/communities/${communityId}/posts/preflight`, {text: 'hi', draft: 'x'})).statusCode).toBe(400)
  })

  it('897: deletion and moderation removal clear the pin; legacy deleted pins never present as pinned', async () => {
    const post = await call(owner, 'POST', '/v1/posts', {text: 'pin cleanup'})
    const postId = post.json().data.id
    const comment = async (user: User, text: string) => {
      const res = await call(user, 'POST', `/v1/posts/${postId}/comments`, {text})
      expect(res.statusCode, res.body).toBe(201)
      return res.json().data.comment_id as string
    }
    const first = await comment(member, 'first')
    const second = await comment(member, 'second')
    // Deterministic normal order, whatever millisecond they were made in.
    await db.updateTable('greenfield_comments').set({created_at: new Date('2026-12-16T10:00:00Z')}).where('comment_id', '=', first).execute()
    await db.updateTable('greenfield_comments').set({created_at: new Date('2026-12-16T10:01:00Z')}).where('comment_id', '=', second).execute()
    const list = async () => (await call(owner, 'GET', `/v1/posts/${postId}/comments`)).json().data.items

    // One slot: pinning the second puts it first.
    expect((await call(owner, 'PUT', `/v1/comments/${second}/pin`)).statusCode).toBe(200)
    let items = await list()
    expect(items[0].comment_id).toBe(second)
    expect(items[0].pinned).toBe(true)

    // The author deletes the pinned reply: pin cleared in the row, normal
    // order restored, never presented pinned.
    expect((await call(member, 'DELETE', `/v1/comments/${second}`)).statusCode).toBe(200)
    const row = await db.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', second).executeTakeFirstOrThrow()
    expect(row.pinned_at).toBeNull()
    expect(row.deleted_at).not.toBeNull()
    items = await list()
    expect(items.map((item: any) => item.comment_id)).toEqual([first, second])
    expect(items[1].pinned).toBe(false)
    expect(items[1].pinned_at).toBeNull()

    // A deleted comment cannot be pinned again.
    expect((await call(owner, 'PUT', `/v1/comments/${second}/pin`)).statusCode).toBe(404)

    // Legacy row deleted before this cleanup existed: pin still in the
    // database, but neither order nor presentation honours it.
    await db.updateTable('greenfield_comments').set({pinned_at: new Date()}).where('comment_id', '=', second).execute()
    items = await list()
    expect(items.map((item: any) => item.comment_id)).toEqual([first, second])
    expect(items[1].pinned).toBe(false)
    expect(items[1].pinned_at).toBeNull()
    await db.updateTable('greenfield_comments').set({pinned_at: null}).where('comment_id', '=', second).execute()

    // Moderation removal of a pinned reply clears the pin too.
    expect((await call(owner, 'PUT', `/v1/comments/${first}/pin`)).statusCode).toBe(200)
    const report = await call(outsider, 'POST', '/v1/reports', {targetType: 'comment', targetId: first, category: 'spam'})
    expect(report.statusCode, report.body).toBe(201)
    const action = await call(admin, 'POST', `/v1/admin/moderation/reports/${report.json().data.id}/actions`, {
      actionType: 'content_removed', note: 'removed', expectedVersion: report.json().data.version,
    })
    expect(action.statusCode, action.body).toBe(200)
    const removed = await db.selectFrom('greenfield_comments').selectAll().where('comment_id', '=', first).executeTakeFirstOrThrow()
    expect(removed.pinned_at).toBeNull()
    expect(removed.deletion_kind).toBe('moderation')
    items = await list()
    expect(items.every((item: any) => item.pinned === false)).toBe(true)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    expect((await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})).statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db.selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }
})
