import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Community Notes P15 (migration 152): crowdsourced context on
// misleading posts. Notes + ratings + the bridging algorithm
// (a note is shown only when raters across viewpoints agree it is
// helpful) + the display endpoint + the open dataset. Contributors
// need an active account at least 7 days old; the suite backdates
// accounts to meet the bar.
describeIfDb('Community Notes P15', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-community-notes-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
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
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  // The contributor bar needs an account at least 7 days old.
  async function makeContributor(user: User): Promise<User> {
    await db.updateTable('greenfield_accounts')
      .set({created_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)})
      .where('account_id', '=', user.accountId).execute()
    return user
  }

  async function createContributor(handle: string, displayName: string): Promise<User> {
    return makeContributor(await createVerifiedUser(handle, displayName))
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  const anon = (method: string, url: string) => app.inject({method: method as never, url})

  async function createPost(user: User, text: string): Promise<string> {
    const post = await authed(user, 'POST', '/v1/posts', {
      text,
      audience: 'public',
      feed: 'forYou',
      idempotencyKey: `community-notes-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  async function createNote(user: User, postId: string, body: Record<string, unknown> = {}) {
    return authed(user, 'POST', `/v1/posts/${postId}/community-notes`, {
      body: 'This claim is misleading: the cited study was retracted in 2024.',
      sources: ['https://example.com/retraction-notice'],
      ...body,
    })
  }

  async function rateNote(user: User, noteId: string, rating: string) {
    return authed(user, 'POST', `/v1/community-notes/${noteId}/ratings`, {rating})
  }

  it('creates a note on a readable post, unshown until rated', async () => {
    const author = await createContributor(`notes-author-${suffix}`, 'Notes Author')
    const postId = await createPost(author, 'The moon landing was faked, obviously.')
    const created = await createNote(author, postId)
    expect(created.statusCode, created.body).toBe(201)
    const note = created.json().data
    expect(note.postId).toBe(postId)
    expect(note.authorActorId).toBe(author.actorId)
    expect(note.body).toContain('retracted in 2024')
    expect(note.sources).toEqual(['https://example.com/retraction-notice'])
    expect(note.status).toBe('needs_more_ratings')
    expect(note.bridgingScore).toBeNull()
    expect(note.helpfulCount).toBe(0)
    expect(note.totalRatings).toBe(0)
    expect(note.viewerRating).toBeNull()
    expect(note.version).toBe(1)
    // Nothing to show yet: the display endpoint returns no note.
    const display = await anon('GET', `/v1/posts/${postId}/community-notes/display`)
    expect(display.statusCode).toBe(200)
    expect(display.json().data.note).toBeNull()
    expect(display.json().data.summary).toEqual({total: 1, helpful: 0, needsMoreRatings: 1, notHelpful: 0})
  })

  it('rejects invalid note shapes', async () => {
    const author = await createContributor(`notes-invalid-${suffix}`, 'Notes Invalid')
    const postId = await createPost(author, 'Invalid note shapes')
    const cases: [string, Record<string, unknown>][] = [
      ['empty body', {body: '   '}],
      ['body too long', {body: 'N'.repeat(1001)}],
      ['http source', {sources: ['http://example.com/x']}],
      ['bad source URL', {sources: ['not-a-url']}],
      ['too many sources', {sources: ['https://example.com/1', 'https://example.com/2', 'https://example.com/3', 'https://example.com/4', 'https://example.com/5', 'https://example.com/6']}],
      ['sources not an array', {sources: 'https://example.com/x'}],
    ]
    for (const [name, overrides] of cases) {
      const response = await createNote(author, postId, overrides)
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
    const listed = await authed(author, 'GET', `/v1/posts/${postId}/community-notes`)
    expect(listed.json().data).toEqual([])
  })

  it('rejects a second note by the same author and a note by a too-new account', async () => {
    const author = await createContributor(`notes-dup-${suffix}`, 'Notes Dup')
    const fresh = await createVerifiedUser(`notes-fresh-${suffix}`, 'Notes Fresh')
    const postId = await createPost(author, 'One note per author')
    expect((await createNote(author, postId)).statusCode).toBe(201)
    expect((await createNote(author, postId)).statusCode).toBe(409)
    const freshPostId = await createPost(fresh, 'Fresh account post')
    const tooNew = await createNote(fresh, freshPostId)
    expect(tooNew.statusCode).toBe(403)
  })

  it('reports eligibility: fresh accounts cannot contribute, aged ones can', async () => {
    const fresh = await createVerifiedUser(`notes-elig-${suffix}`, 'Notes Elig')
    const aged = await createContributor(`notes-elig-aged-${suffix}`, 'Notes Elig Aged')
    const freshEligibility = await authed(fresh, 'GET', '/v1/community-notes/eligibility')
    expect(freshEligibility.statusCode).toBe(200)
    expect(freshEligibility.json().data.canContribute).toBe(false)
    expect(freshEligibility.json().data.reasons).toContain('account-too-new')
    expect(freshEligibility.json().data.minimumAccountAgeDays).toBe(7)
    const agedEligibility = await authed(aged, 'GET', '/v1/community-notes/eligibility')
    expect(agedEligibility.statusCode).toBe(200)
    expect(agedEligibility.json().data.canContribute).toBe(true)
    expect(agedEligibility.json().data.reasons).toEqual([])
  })

  it('shows a note once five raters agree it is helpful, and only then', async () => {
    const author = await createContributor(`notes-help-${suffix}`, 'Notes Help')
    const raters = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map(letter => createContributor(`notes-help-${letter}-${suffix}`, `Help Rater ${letter}`)),
    )
    const postId = await createPost(author, 'Vaccines contain microchips, pass it on.')
    const created = await createNote(author, postId)
    expect(created.statusCode).toBe(201)
    const noteId = created.json().data.id as string
    for (const [index, rater] of raters.entries()) {
      const rated = await rateNote(rater, noteId, 'helpful')
      expect(rated.statusCode, rated.body).toBe(200)
      // Not shown until the fifth rating lands.
      expect(rated.json().data.status).toBe(index < 4 ? 'needs_more_ratings' : 'helpful')
    }
    const rated = await authed(raters[0]!, 'GET', `/v1/community-notes/${noteId}`)
    expect(rated.json().data.status).toBe('helpful')
    expect(rated.json().data.bridgingScore).toBeGreaterThanOrEqual(0.6)
    expect(rated.json().data.helpfulCount).toBe(5)
    expect(rated.json().data.totalRatings).toBe(5)
    expect(rated.json().data.viewerRating).toBe('helpful')
    // Another reader sees the counts but not anyone else's rating.
    const other = await authed(author, 'GET', `/v1/community-notes/${noteId}`)
    expect(other.json().data.viewerRating).toBeNull()
    expect(other.json().data.helpfulCount).toBe(5)
    // The display endpoint now shows the note.
    const display = await anon('GET', `/v1/posts/${postId}/community-notes/display`)
    expect(display.json().data.note.id).toBe(noteId)
    expect(display.json().data.summary).toEqual({total: 1, helpful: 1, needsMoreRatings: 0, notHelpful: 0})
  })

  it('keeps a split note unshown: disagreement across viewpoints is not helpful', async () => {
    const author = await createContributor(`notes-split-${suffix}`, 'Notes Split')
    const raters = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(letter => createContributor(`notes-split-${letter}-${suffix}`, `Split Rater ${letter}`)),
    )
    const postId = await createPost(author, 'A contested claim, argued both ways.')
    const created = await createNote(author, postId)
    const noteId = created.json().data.id as string
    for (const rater of raters.slice(0, 3)) expect((await rateNote(rater, noteId, 'helpful')).statusCode).toBe(200)
    for (const rater of raters.slice(3)) expect((await rateNote(rater, noteId, 'not_helpful')).statusCode).toBe(200)
    const fetched = await authed(author, 'GET', `/v1/community-notes/${noteId}`)
    expect(fetched.json().data.status).toBe('needs_more_ratings')
    expect(fetched.json().data.bridgingScore).toBeLessThan(0.6)
    expect(fetched.json().data.helpfulCount).toBe(3)
    expect(fetched.json().data.notHelpfulCount).toBe(3)
    const display = await anon('GET', `/v1/posts/${postId}/community-notes/display`)
    expect(display.json().data.note).toBeNull()
    expect(display.json().data.summary).toEqual({total: 1, helpful: 0, needsMoreRatings: 1, notHelpful: 0})
  })

  it('lets a rater change their rating and remove it, recomputing each time', async () => {
    const author = await createContributor(`notes-change-${suffix}`, 'Notes Change')
    const raters = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map(letter => createContributor(`notes-change-${letter}-${suffix}`, `Change Rater ${letter}`)),
    )
    const postId = await createPost(author, 'A claim that gets re-rated.')
    const created = await createNote(author, postId)
    const noteId = created.json().data.id as string
    for (const rater of raters) expect((await rateNote(rater, noteId, 'helpful')).statusCode).toBe(200)
    let fetched = await authed(author, 'GET', `/v1/community-notes/${noteId}`)
    expect(fetched.json().data.status).toBe('helpful')
    // Three raters flip to not helpful: the note stops being shown.
    for (const rater of raters.slice(0, 3)) {
      const changed = await rateNote(rater, noteId, 'not_helpful')
      expect(changed.statusCode).toBe(200)
    }
    fetched = await authed(author, 'GET', `/v1/community-notes/${noteId}`)
    expect(fetched.json().data.status).not.toBe('helpful')
    expect(fetched.json().data.helpfulCount).toBe(2)
    expect(fetched.json().data.notHelpfulCount).toBe(3)
    const display = await anon('GET', `/v1/posts/${postId}/community-notes/display`)
    expect(display.json().data.note).toBeNull()
    // Removing a rating recomputes too: 2 helpful + 2 not helpful is
    // still not shown, and the counts move.
    const removed = await authed(raters[0]!, 'DELETE', `/v1/community-notes/${noteId}/ratings`)
    expect(removed.statusCode).toBe(200)
    expect(removed.json().data.totalRatings).toBe(4)
    expect(removed.json().data.status).toBe('needs_more_ratings')
    expect(removed.json().data.bridgingScore).toBeNull()
    const removedAgain = await authed(raters[0]!, 'DELETE', `/v1/community-notes/${noteId}/ratings`)
    expect(removedAgain.statusCode).toBe(404)
  })

  it('refuses ratings on your own note, bad rating values and missing notes', async () => {
    const author = await createContributor(`notes-own-${suffix}`, 'Notes Own')
    const rater = await createContributor(`notes-own-rater-${suffix}`, 'Notes Own Rater')
    const postId = await createPost(author, 'Note your own note.')
    const created = await createNote(author, postId)
    const noteId = created.json().data.id as string
    expect((await rateNote(author, noteId, 'helpful')).statusCode).toBe(403)
    expect((await rateNote(rater, noteId, 'love-it')).statusCode).toBe(400)
    expect((await rateNote(rater, randomUUID(), 'helpful')).statusCode).toBe(404)
    const missing = await authed(rater, 'GET', `/v1/community-notes/${randomUUID()}`)
    expect(missing.statusCode).toBe(404)
    const missingPost = await createNote(author, randomUUID())
    expect(missingPost.statusCode).toBe(404)
    const missingDisplay = await anon('GET', `/v1/posts/${randomUUID()}/community-notes/display`)
    expect(missingDisplay.statusCode).toBe(404)
  })

  it('deletes only by the author, and the note disappears from list and display', async () => {
    const author = await createContributor(`notes-del-${suffix}`, 'Notes Del')
    const other = await createContributor(`notes-del-other-${suffix}`, 'Notes Del Other')
    const postId = await createPost(author, 'A note that gets deleted.')
    const created = await createNote(author, postId)
    const noteId = created.json().data.id as string
    expect((await authed(other, 'DELETE', `/v1/community-notes/${noteId}`)).statusCode).toBe(403)
    const deleted = await authed(author, 'DELETE', `/v1/community-notes/${noteId}`)
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data.deleted).toBe(true)
    expect((await authed(author, 'GET', `/v1/community-notes/${noteId}`)).statusCode).toBe(404)
    const listed = await authed(author, 'GET', `/v1/posts/${postId}/community-notes`)
    expect(listed.json().data).toEqual([])
    const display = await anon('GET', `/v1/posts/${postId}/community-notes/display`)
    expect(display.json().data.note).toBeNull()
    expect(display.json().data.summary.total).toBe(0)
  })

  it('publishes the open dataset with hashed rater ids and the algorithm block', async () => {
    const author = await createContributor(`notes-open-${suffix}`, 'Notes Open')
    const raters = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map(letter => createContributor(`notes-open-${letter}-${suffix}`, `Open Rater ${letter}`)),
    )
    const postId = await createPost(author, 'An open-data claim.')
    const created = await createNote(author, postId)
    const noteId = created.json().data.id as string
    for (const rater of raters) expect((await rateNote(rater, noteId, 'helpful')).statusCode).toBe(200)
    const open = await anon('GET', '/v1/community-notes/open-data')
    expect(open.statusCode).toBe(200)
    const data = open.json().data
    expect(data.algorithm.name).toBe('modula-bridging-v1')
    expect(data.algorithm.minRatings).toBe(5)
    expect(data.algorithm.helpfulThreshold).toBe(0.6)
    const note = data.notes.find((entry: {id: string}) => entry.id === noteId)
    expect(note).toBeDefined()
    expect(note.status).toBe('helpful')
    expect(note.bridgingScore).toBeGreaterThanOrEqual(0.6)
    const noteRatings = data.ratings.filter((entry: {noteId: string}) => entry.noteId === noteId)
    expect(noteRatings).toHaveLength(5)
    for (const entry of noteRatings) {
      expect(entry.raterId).toMatch(/^[0-9a-f]{64}$/)
      expect(raters.map(rater => rater.actorId)).not.toContain(entry.raterId)
      expect(entry.rating).toBe('helpful')
    }
  })

  it('lists notes with a status filter', async () => {
    const author = await createContributor(`notes-filter-${suffix}`, 'Notes Filter')
    const raters = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map(letter => createContributor(`notes-filter-${letter}-${suffix}`, `Filter Rater ${letter}`)),
    )
    const other = await createContributor(`notes-filter-other-${suffix}`, 'Notes Filter Other')
    const postId = await createPost(author, 'Two notes, one helpful.')
    const first = await createNote(author, postId)
    const firstId = first.json().data.id as string
    const second = await createNote(other, postId, {body: 'A second note on the same post, still unrated.'})
    expect(second.statusCode).toBe(201)
    for (const rater of raters) expect((await rateNote(rater, firstId, 'helpful')).statusCode).toBe(200)
    const all = await authed(author, 'GET', `/v1/posts/${postId}/community-notes`)
    expect(all.json().data).toHaveLength(2)
    expect(all.json().data[0].id).toBe(firstId)
    const helpful = await authed(author, 'GET', `/v1/posts/${postId}/community-notes?status=helpful`)
    expect(helpful.json().data.map((note: {id: string}) => note.id)).toEqual([firstId])
    const pending = await authed(author, 'GET', `/v1/posts/${postId}/community-notes?status=needs_more_ratings`)
    expect(pending.json().data).toHaveLength(1)
    const bad = await authed(author, 'GET', `/v1/posts/${postId}/community-notes?status=bogus`)
    expect(bad.statusCode).toBe(400)
  })
})
