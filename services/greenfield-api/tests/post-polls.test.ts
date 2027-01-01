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

// Posts P6 (post-level polls, migration 137): one poll per post, 2-4
// options of at most 25 characters, open 5 minutes to 7 days. The
// /v1/posts/:postId/poll create/get/vote/cancel routes, X-model
// validation, one vote per actor, vote changes, results visibility
// (always / afterVote / afterClose), author-only create/cancel.
describeIfDb('Posts P6 post polls', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-post-polls-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4050'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4050'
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
      idempotencyKey: `post-polls-${suffix}-${randomUUID()}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    return post.json().data.id as string
  }

  const closesIn = (ms: number) => new Date(Date.now() + ms).toISOString()
  const pollBody = (overrides: Record<string, unknown> = {}) => ({
    options: ['Red', 'Blue'],
    closesAt: closesIn(60 * 60 * 1000),
    ...overrides,
  })

  async function createPoll(user: User, postId: string, body: Record<string, unknown> = {}) {
    return authed(user, 'POST', `/v1/posts/${postId}/poll`, pollBody(body))
  }

  async function uploadReady(user: User, filename = 'choice.png', mimeType = 'image/png', bytes: Buffer = png): Promise<string> {
    const created = await app.inject({
      method: 'POST', url: '/v1/attachments/uploads',
      headers: {authorization: `Bearer ${user.accessToken}`},
      payload: {filename, mimeType, size: bytes.length},
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/octet-stream'},
      payload: bytes,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    expect(uploaded.json().data.attachment.status).toBe('ready')
    return session.attachmentId as string
  }

  it('creates a poll on the author own post and hides results before voting', async () => {
    const author = await createVerifiedUser(`poll-author-${suffix}`, 'Poll Author')
    const postId = await createPost(author, 'Which colour wins?')
    const created = await createPoll(author, postId, {question: 'Pick one'})
    expect(created.statusCode, created.body).toBe(201)
    const poll = created.json().data
    expect(poll.postId).toBe(postId)
    expect(poll.creatorActorId).toBe(author.actorId)
    expect(poll.question).toBe('Pick one')
    expect(poll.options.map((option: {text: string}) => option.text)).toEqual(['Red', 'Blue'])
    expect(poll.status).toBe('open')
    expect(poll.closed).toBe(false)
    expect(poll.allowVoteChanges).toBe(true)
    expect(poll.resultsVisibility).toBe('afterVote')
    expect(poll.viewerOptionId).toBeNull()
    // afterVote: counts hidden until the viewer votes.
    expect(poll.options[0].voteCount).toBeNull()
    expect(poll.totalVotes).toBeNull()
    expect(poll.version).toBe(1)
  })

  it('defaults the question to null: the post text is the question', async () => {
    const author = await createVerifiedUser(`poll-noq-${suffix}`, 'Poll No Question')
    const postId = await createPost(author, 'Tea or coffee?')
    const created = await createPoll(author, postId)
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data.question).toBeNull()
  })

  it('rejects invalid poll shapes (X model: 2-4 options, 25 chars, 5 min-7 days)', async () => {
    const author = await createVerifiedUser(`poll-invalid-${suffix}`, 'Poll Invalid')
    const postId = await createPost(author, 'Invalid poll shapes')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['one option', {options: ['Only']}],
      ['five options', {options: ['A', 'B', 'C', 'D', 'E']}],
      ['option too long', {options: ['A'.repeat(26), 'B']}],
      ['duplicate options', {options: ['Same', 'same']}],
      ['closes too soon', {closesAt: closesIn(60 * 1000)}],
      ['closes too late', {closesAt: closesIn(8 * 24 * 60 * 60 * 1000)}],
      ['closes not a date', {closesAt: 'not-a-date'}],
      ['question too long', {question: 'Q'.repeat(201)}],
    ]
    for (const [name, overrides] of cases) {
      const response = await createPoll(author, postId, overrides)
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
    // No poll was created by the rejected attempts.
    const fetched = await authed(author, 'GET', `/v1/posts/${postId}/poll`)
    expect(fetched.statusCode).toBe(404)
  })

  it('rejects a second poll on the same post and a poll by a non-author', async () => {
    const author = await createVerifiedUser(`poll-dup-${suffix}`, 'Poll Dup')
    const other = await createVerifiedUser(`poll-other-${suffix}`, 'Poll Other')
    const postId = await createPost(author, 'One poll only')
    expect((await createPoll(author, postId)).statusCode).toBe(201)
    const second = await createPoll(author, postId)
    expect(second.statusCode).toBe(409)
    const otherPostId = await createPost(other, 'Not your post')
    const foreign = await createPoll(author, otherPostId)
    expect(foreign.statusCode).toBe(403)
  })

  it('returns 404 for a poll on a missing post and for a post without a poll', async () => {
    const author = await createVerifiedUser(`poll-404-${suffix}`, 'Poll 404')
    const missing = await createPoll(author, randomUUID())
    expect(missing.statusCode).toBe(404)
    const postId = await createPost(author, 'No poll here')
    const fetched = await authed(author, 'GET', `/v1/posts/${postId}/poll`)
    expect(fetched.statusCode).toBe(404)
    const voted = await authed(author, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: randomUUID()})
    expect(voted.statusCode).toBe(404)
  })

  it('counts votes, reveals results after voting, and moves a changed vote', async () => {
    const author = await createVerifiedUser(`poll-vote-${suffix}`, 'Poll Vote')
    const voter = await createVerifiedUser(`poll-voter-${suffix}`, 'Poll Voter')
    const postId = await createPost(author, 'Vote for a colour')
    const created = await createPoll(author, postId)
    expect(created.statusCode).toBe(201)
    const poll = created.json().data
    const [red, blue] = poll.options as Array<{id: string}>

    // Anonymous read of a public post poll: counts hidden (afterVote).
    const anonRead = await anon('GET', `/v1/posts/${postId}/poll`)
    expect(anonRead.statusCode).toBe(200)
    expect(anonRead.json().data.options[0].voteCount).toBeNull()

    const badVote = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: randomUUID()})
    expect(badVote.statusCode).toBe(400)

    const voted = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: red!.id})
    expect(voted.statusCode, voted.body).toBe(200)
    expect(voted.json().data.viewerOptionId).toBe(red!.id)
    expect(voted.json().data.options[0].voteCount).toBe(1)
    expect(voted.json().data.options[1].voteCount).toBe(0)
    expect(voted.json().data.totalVotes).toBe(1)

    // Same vote again is idempotent.
    const again = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: red!.id})
    expect(again.statusCode).toBe(200)
    expect(again.json().data.totalVotes).toBe(1)

    // Changing the vote moves the count (allowVoteChanges defaults true).
    const changed = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: blue!.id})
    expect(changed.statusCode).toBe(200)
    expect(changed.json().data.viewerOptionId).toBe(blue!.id)
    expect(changed.json().data.options[0].voteCount).toBe(0)
    expect(changed.json().data.options[1].voteCount).toBe(1)
  })

  it('refuses vote changes when allowVoteChanges is false', async () => {
    const author = await createVerifiedUser(`poll-fixed-${suffix}`, 'Poll Fixed')
    const voter = await createVerifiedUser(`poll-fixed-voter-${suffix}`, 'Poll Fixed Voter')
    const postId = await createPost(author, 'No changing your mind')
    const created = await createPoll(author, postId, {allowVoteChanges: false})
    expect(created.statusCode).toBe(201)
    const [first, second] = created.json().data.options as Array<{id: string}>
    expect((await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: first!.id})).statusCode).toBe(200)
    const changed = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: second!.id})
    expect(changed.statusCode).toBe(409)
  })

  it('shows results immediately when resultsVisibility is always', async () => {
    const author = await createVerifiedUser(`poll-always-${suffix}`, 'Poll Always')
    const voter = await createVerifiedUser(`poll-always-voter-${suffix}`, 'Poll Always Voter')
    const postId = await createPost(author, 'Always visible results')
    const created = await createPoll(author, postId, {resultsVisibility: 'always'})
    expect(created.statusCode).toBe(201)
    expect(created.json().data.options[0].voteCount).toBe(0)
    expect(created.json().data.totalVotes).toBe(0)
    const [first] = created.json().data.options as Array<{id: string}>
    const voted = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: first!.id})
    expect(voted.json().data.totalVotes).toBe(1)
  })

  it('closes on schedule and reveals afterClose results', async () => {
    const author = await createVerifiedUser(`poll-close-${suffix}`, 'Poll Close')
    const voter = await createVerifiedUser(`poll-close-voter-${suffix}`, 'Poll Close Voter')
    const postId = await createPost(author, 'Closing soon')
    const created = await createPoll(author, postId, {resultsVisibility: 'afterClose'})
    expect(created.statusCode).toBe(201)
    const poll = created.json().data
    expect(poll.options[0].voteCount).toBeNull()
    // Force the close by moving closes_at into the past.
    await db.updateTable('greenfield_post_polls').set({closes_at: new Date(Date.now() - 1000)}).where('poll_id', '=', poll.id).execute()
    const fetched = await authed(voter, 'GET', `/v1/posts/${postId}/poll`)
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.closed).toBe(true)
    expect(fetched.json().data.totalVotes).toBe(0)
    const voted = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: poll.options[0].id})
    expect(voted.statusCode).toBe(409)
  })

  it('cancels only by the author with the expected version, then refuses votes', async () => {
    const author = await createVerifiedUser(`poll-cancel-${suffix}`, 'Poll Cancel')
    const other = await createVerifiedUser(`poll-cancel-other-${suffix}`, 'Poll Cancel Other')
    const voter = await createVerifiedUser(`poll-cancel-voter-${suffix}`, 'Poll Cancel Voter')
    const postId = await createPost(author, 'Cancelled poll')
    const created = await createPoll(author, postId)
    expect(created.statusCode).toBe(201)
    const poll = created.json().data
    const wrongVersion = await authed(author, 'PATCH', `/v1/posts/${postId}/poll`, {status: 'cancelled', expectedVersion: 99})
    expect(wrongVersion.statusCode).toBe(409)
    const foreign = await authed(other, 'PATCH', `/v1/posts/${postId}/poll`, {status: 'cancelled', expectedVersion: 1})
    expect(foreign.statusCode).toBe(403)
    const cancelled = await authed(author, 'PATCH', `/v1/posts/${postId}/poll`, {status: 'cancelled', expectedVersion: 1})
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.status).toBe('cancelled')
    expect(cancelled.json().data.closed).toBe(true)
    expect(cancelled.json().data.version).toBe(2)
    const voted = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: poll.options[0].id})
    expect(voted.statusCode).toBe(409)
  })

  // Find 405: one optional image per choice, provisional migration 188.
  it('binds a choice image beside plain strings and serves it where the public post is visible', async () => {
    const author = await createVerifiedUser(`poll-img-${suffix}`, 'Poll Image')
    const postId = await createPost(author, 'Which cover?')
    const attachmentId = await uploadReady(author)
    // Unbound, the image is the owner's alone.
    expect((await anon('GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
    const created = await createPoll(author, postId, {options: [
      {text: 'Cover A', imageAttachmentId: attachmentId, imageAltText: '  A red cover  '},
      'Cover B',
      {text: 'Cover C'},
    ]})
    expect(created.statusCode, created.body).toBe(201)
    const poll = created.json().data
    expect(poll.options[0].image).toEqual({
      attachmentId,
      url: `http://127.0.0.1:4050/v1/attachments/${attachmentId}/content`,
      altText: 'A red cover',
    })
    expect(poll.options[1].image).toBeNull()
    expect(poll.options[2].image).toBeNull()
    const attachment = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(attachment.attached_at).not.toBeNull()
    // The public post carries the image with it; voting is unchanged.
    expect((await anon('GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(200)
    const voter = await createVerifiedUser(`poll-img-v-${suffix}`, 'Poll Image Voter')
    const voted = await authed(voter, 'POST', `/v1/posts/${postId}/poll/vote`, {optionId: poll.options[0].id})
    expect(voted.statusCode, voted.body).toBe(200)
    expect(voted.json().data.options[0].image.attachmentId).toBe(attachmentId)
    expect(voted.json().data.options[0].voteCount).toBe(1)
    // Deletion of the post takes the image with it for everyone else.
    await db.updateTable('posts').set({deleted_at: new Date()}).where('id', '=', postId).execute()
    expect((await anon('GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
    expect((await authed(voter, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
  })

  it('keeps a private post choice image private', async () => {
    const author = await createVerifiedUser(`poll-priv-${suffix}`, 'Poll Private')
    const other = await createVerifiedUser(`poll-priv-o-${suffix}`, 'Poll Private Other')
    const postId = await createPost(author, 'Private covers')
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', postId).execute()
    const attachmentId = await uploadReady(author)
    const created = await createPoll(author, postId, {options: [
      {text: 'Mine', imageAttachmentId: attachmentId, imageAltText: 'My cover'},
      'Other',
    ]})
    expect(created.statusCode, created.body).toBe(201)
    expect((await authed(author, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(200)
    expect((await authed(other, 'GET', `/v1/posts/${postId}/poll`)).statusCode).toBe(404)
    expect((await authed(other, 'GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
    expect((await anon('GET', `/v1/attachments/${attachmentId}/content`)).statusCode).toBe(403)
  })

  it('requires alt text with an image and one attachment at most once per poll', async () => {
    const author = await createVerifiedUser(`poll-alt-${suffix}`, 'Poll Alt')
    const postId = await createPost(author, 'Alt rules')
    const attachmentId = await uploadReady(author)
    const cases: Array<[string, unknown[]]> = [
      ['missing alt', [{text: 'A', imageAttachmentId: attachmentId}, 'B']],
      ['blank alt', [{text: 'A', imageAttachmentId: attachmentId, imageAltText: '   '}, 'B']],
      ['alt too long', [{text: 'A', imageAttachmentId: attachmentId, imageAltText: 'x'.repeat(501)}, 'B']],
      ['alt without image', [{text: 'A', imageAltText: 'Orphan alt'}, 'B']],
      ['bad attachment id', [{text: 'A', imageAttachmentId: 'not-a-uuid', imageAltText: 'Alt'}, 'B']],
      ['same image twice', [
        {text: 'A', imageAttachmentId: attachmentId, imageAltText: 'First'},
        {text: 'B', imageAttachmentId: attachmentId, imageAltText: 'Second'},
      ]],
    ]
    for (const [name, options] of cases) {
      const response = await createPoll(author, postId, {options})
      expect(response.statusCode, `${name}: ${response.body}`).toBe(400)
    }
    // Nothing was created or bound by the refused attempts, and the
    // database pair check refuses an image without alt text directly.
    expect((await authed(author, 'GET', `/v1/posts/${postId}/poll`)).statusCode).toBe(404)
    const attachment = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(attachment.attached_at).toBeNull()
    const created = await createPoll(author, postId, {options: [
      {text: 'A', imageAttachmentId: attachmentId, imageAltText: 'x'.repeat(500)}, 'B',
    ]})
    expect(created.statusCode, created.body).toBe(201)
    await expect(db.updateTable('greenfield_post_poll_options').set({image_alt_text: null})
      .where('image_attachment_id', '=', attachmentId).execute()).rejects.toThrow()
  })

  it('refuses foreign, unready, non-image, draft-reserved and scheduled-reserved choice images', async () => {
    const author = await createVerifiedUser(`poll-own-${suffix}`, 'Poll Ownership')
    const other = await createVerifiedUser(`poll-own-o-${suffix}`, 'Poll Ownership Other')
    const attempt = async (attachmentId: string) => {
      const postId = await createPost(author, `Refused ${randomUUID().slice(0, 8)}`)
      return createPoll(author, postId, {options: [
        {text: 'A', imageAttachmentId: attachmentId, imageAltText: 'Alt'}, 'B',
      ]})
    }
    // Another account's ready image.
    expect((await attempt(await uploadReady(other))).statusCode).toBe(403)
    // An upload session that never received bytes is not ready.
    const pending = await app.inject({
      method: 'POST', url: '/v1/attachments/uploads',
      headers: {authorization: `Bearer ${author.accessToken}`},
      payload: {filename: 'later.png', mimeType: 'image/png', size: png.length},
    })
    expect(pending.statusCode, pending.body).toBe(201)
    expect((await attempt(pending.json().data.attachmentId)).statusCode).toBe(409)
    // A ready attachment of another kind.
    expect((await attempt(await uploadReady(author, 'notes.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n')))).statusCode).toBe(400)
    // Reserved by a live post draft.
    const now = new Date()
    const draftImage = await uploadReady(author)
    const draftId = randomUUID()
    await db.insertInto('greenfield_post_drafts').values({
      draft_id: draftId, owner_actor_id: author.actorId, idempotency_key: null, text: 'Draft',
      feed: 'forYou', audience: 'public', reply_permission: 'everyone', publish_to_atproto: false,
      state: 'editing', published_post_id: null, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    await db.insertInto('greenfield_post_draft_content').values({
      draft_id: draftId, attachment_id: draftImage, content_type: 'image', caption: null, position: 0, created_at: now,
    }).execute()
    expect((await attempt(draftImage)).statusCode).toBe(409)
    // Reserved by a pending scheduled post.
    const scheduledImage = await uploadReady(author)
    const scheduledPostId = randomUUID()
    await db.insertInto('greenfield_scheduled_posts').values({
      scheduled_post_id: scheduledPostId, owner_actor_id: author.actorId, idempotency_key: null, text: 'Later',
      feed: 'forYou', audience: 'public', reply_permission: 'everyone', publish_to_atproto: false,
      state: 'pending', publish_at: new Date(Date.now() + 60 * 60 * 1000), published_post_id: null,
      failure_reason: null, attempts: 0, background_job_id: null, created_at: now, updated_at: now, version: 1,
    }).execute()
    await db.insertInto('greenfield_scheduled_post_content').values({
      scheduled_post_id: scheduledPostId, attachment_id: scheduledImage, content_type: 'image', caption: null, position: 0, created_at: now,
    }).execute()
    expect((await attempt(scheduledImage)).statusCode).toBe(409)
  })

  it('binds one image once when two polls race for it', async () => {
    const author = await createVerifiedUser(`poll-race-${suffix}`, 'Poll Race')
    const first = await createPost(author, 'Race one')
    const second = await createPost(author, 'Race two')
    const attachmentId = await uploadReady(author)
    const options = [{text: 'A', imageAttachmentId: attachmentId, imageAltText: 'Contested'}, 'B']
    const responses = await Promise.all([
      createPoll(author, first, {options}),
      createPoll(author, second, {options}),
    ])
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 409])
    const bindings = await db.selectFrom('greenfield_post_poll_options').select('poll_id')
      .where('image_attachment_id', '=', attachmentId).execute()
    expect(bindings).toHaveLength(1)
  })
})
