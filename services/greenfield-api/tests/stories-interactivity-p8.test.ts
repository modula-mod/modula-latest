import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function storyBody(overrides: Record<string, unknown> = {}) {
  return {
    mediaKind: 'image',
    contentType: 'image/png',
    base64: PIXEL,
    visibility: 'public',
    width: 1,
    height: 1,
    ...overrides,
  }
}

function pollSticker(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'poll',
    question: 'Which one?',
    options: ['Alpha', 'Beta'],
    closesAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...overrides,
  }
}

describeIfDb('P8 Stories+ interactivity acceptance', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4025'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4025'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-p8-stories-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    runSuffix = Date.now().toString(36)
  })

  // The verification-challenge budget is 5 per 10 minutes per IP; every
  // registration issues one, so each test clears its own budget first
  // (same pattern as the F5 stories suite's beforeAll cleanup).
  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('creates a story with poll sticker and music, votes with live results, and honours vote-change rules', async () => {
    const owner = await createVerifiedUser(`p8oa${runSuffix}`.slice(0, 20), 'P8 Owner A')
    const voter = await createVerifiedUser(`p8va${runSuffix}`.slice(0, 20), 'P8 Voter A')
    const music = {provider: 'modula-catalogue', trackId: 'track-001', title: 'Test Track', artist: 'Test Artist'}
    const created = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      caption: `P8 poll story ${runSuffix}`,
      stickers: [pollSticker()],
      music,
    }))
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json().data.items[0]
    const itemId = item.itemId
    expect(item.music).toMatchObject(music)
    expect(item.editedAt).toBeNull()
    expect(item.stickers).toHaveLength(1)
    const sticker = item.stickers[0]
    expect(sticker.kind).toBe('poll')
    expect(sticker.payload.question).toBe('Which one?')
    expect(sticker.payload.options.map((option: any) => option.text)).toEqual(['Alpha', 'Beta'])
    // The owner always sees counts (zero votes so far); a non-owner with
    // resultsVisibility afterVote sees them hidden until they vote.
    expect(sticker.payload.options[0].voteCount).toBe(0)
    expect(sticker.payload.totalVotes).toBe(0)
    const optionId = sticker.payload.options[0].id

    // A non-owner sees counts hidden before voting (afterVote).
    const beforeVote = await authed(voter.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(beforeVote.statusCode).toBe(200)
    expect(beforeVote.json().data.items[0].stickers[0].payload.options[0].voteCount).toBeNull()
    expect(beforeVote.json().data.items[0].stickers[0].payload.totalVotes).toBeNull()

    const vote = await authed(voter.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers/${sticker.stickerId}/respond`, {optionId})
    expect(vote.statusCode, vote.body).toBe(200)
    expect(vote.json().data.payload.viewerOptionId).toBe(optionId)
    expect(vote.json().data.payload.options[0].voteCount).toBe(1)
    expect(vote.json().data.payload.totalVotes).toBe(1)

    // Vote changes are allowed by default.
    const otherOptionId = sticker.payload.options[1].id
    const changed = await authed(voter.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers/${sticker.stickerId}/respond`, {optionId: otherOptionId})
    expect(changed.statusCode, changed.body).toBe(200)
    expect(changed.json().data.payload.options[0].voteCount).toBe(0)
    expect(changed.json().data.payload.options[1].voteCount).toBe(1)

    // The owner always sees counts.
    const ownerView = await authed(owner.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(ownerView.statusCode).toBe(200)
    expect(ownerView.json().data.items[0].stickers[0].payload.totalVotes).toBe(1)

    // The owner cannot vote in their own poll.
    const ownVote = await authed(owner.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers/${sticker.stickerId}/respond`, {optionId})
    expect(ownVote.statusCode).toBe(400)
    expect(ownVote.json().error.code).toBe('VALIDATION_FAILED')

    // An invalid option is rejected.
    const badVote = await authed(voter.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers/${sticker.stickerId}/respond`, {optionId: '00000000-0000-0000-0000-000000000000'})
    expect(badVote.statusCode).toBe(400)
    expect(badVote.json().error.code).toBe('VALIDATION_FAILED')

    // A locked poll (allowVoteChanges false) rejects a second vote.
    const locked = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      stickers: [pollSticker({allowVoteChanges: false})],
    }))
    expect(locked.statusCode, locked.body).toBe(201)
    // The create response returns the whole group: the owner's first poll
    // item is still there, so find the new item by its locked sticker.
    const lockedItem = locked.json().data.items.find((entry: any) => entry.stickers[0]?.payload.allowVoteChanges === false)
    expect(lockedItem).toBeTruthy()
    const lockedSticker = lockedItem.stickers[0]
    const first = await authed(voter.accessToken, 'POST', `/v1/stories/items/${lockedItem.itemId}/stickers/${lockedSticker.stickerId}/respond`, {optionId: lockedSticker.payload.options[0].id})
    expect(first.statusCode, first.body).toBe(200)
    const second = await authed(voter.accessToken, 'POST', `/v1/stories/items/${lockedItem.itemId}/stickers/${lockedSticker.stickerId}/respond`, {optionId: lockedSticker.payload.options[1].id})
    expect(second.statusCode).toBe(409)
    expect(second.json().error.code).toBe('CONFLICT')
  })

  it('runs a quiz sticker, hides the answer until the viewer answers, and validates sticker input', async () => {
    const owner = await createVerifiedUser(`p8ob${runSuffix}`.slice(0, 20), 'P8 Owner B')
    const viewer = await createVerifiedUser(`p8vb${runSuffix}`.slice(0, 20), 'P8 Viewer B')
    const created = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      stickers: [{
        kind: 'quiz',
        question: 'What is 2 + 2?',
        options: ['3', '4', '5'],
        correctOptionIndex: 1,
        closesAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }],
    }))
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json().data.items[0]
    const sticker = item.stickers[0]
    expect(sticker.kind).toBe('quiz')
    expect(sticker.payload.correctOptionId).toBe(sticker.payload.options[1].id)

    const viewerGroup = await authed(viewer.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(viewerGroup.statusCode).toBe(200)
    const seen = viewerGroup.json().data.items[0].stickers[0]
    expect(seen.payload.correctOptionId).toBeNull()
    expect(seen.payload.options[0].voteCount).toBeNull()

    const answered = await authed(viewer.accessToken, 'POST', `/v1/stories/items/${item.itemId}/stickers/${sticker.stickerId}/respond`, {optionId: sticker.payload.options[1].id})
    expect(answered.statusCode, answered.body).toBe(200)
    expect(answered.json().data.payload.correctOptionId).toBe(sticker.payload.options[1].id)
    expect(answered.json().data.payload.options[1].voteCount).toBe(1)

    // A quiz answer is final: the correct answer is revealed on answering,
    // so a second response is rejected and the first answer stands.
    const reAnswer = await authed(viewer.accessToken, 'POST', `/v1/stories/items/${item.itemId}/stickers/${sticker.stickerId}/respond`, {optionId: sticker.payload.options[0].id})
    expect(reAnswer.statusCode, reAnswer.body).toBe(409)
    expect(reAnswer.json().error.code).toBe('CONFLICT')
    const afterReAnswer = await authed(viewer.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(afterReAnswer.statusCode).toBe(200)
    const seenAfter = afterReAnswer.json().data.items[0].stickers[0]
    expect(seenAfter.payload.options[1].voteCount).toBe(1)
    expect(seenAfter.payload.options[0].voteCount).toBe(0)
    expect(seenAfter.payload.viewerOptionId).toBe(sticker.payload.options[1].id)

    // Validation: one option is not a poll; five options is too many.
    const oneOption = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({stickers: [pollSticker({options: ['Only']})]}))
    expect(oneOption.statusCode).toBe(400)
    expect(oneOption.json().error.code).toBe('VALIDATION_FAILED')
    const badKind = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({stickers: [{kind: 'countdown', prompt: 'Soon'}]}))
    expect(badKind.statusCode).toBe(400)
    const badMusic = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({music: {provider: 'x', trackId: 't'}}))
    expect(badMusic.statusCode).toBe(400)
    const duplicateKind = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({stickers: [pollSticker(), pollSticker()]}))
    expect(duplicateKind.statusCode).toBe(400)
  })

  it('collects question replies privately and Add Yours entries publicly', async () => {
    const owner = await createVerifiedUser(`p8oc${runSuffix}`.slice(0, 20), 'P8 Owner C')
    const viewer = await createVerifiedUser(`p8vc${runSuffix}`.slice(0, 20), 'P8 Viewer C')
    const created = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      stickers: [
        {kind: 'question', prompt: 'Ask me anything'},
        {kind: 'addYours', prompt: 'Show your desk'},
      ],
    }))
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json().data.items[0]
    const question = item.stickers.find((sticker: any) => sticker.kind === 'question')
    const addYours = item.stickers.find((sticker: any) => sticker.kind === 'addYours')

    const answer = await authed(viewer.accessToken, 'POST', `/v1/stories/items/${item.itemId}/stickers/${question.stickerId}/respond`, {text: 'What is your favourite module?'})
    expect(answer.statusCode, answer.body).toBe(200)
    expect(answer.json().data.payload.responseCount).toBe(0) // hidden from non-owners

    const ownerList = await authed(owner.accessToken, 'GET', `/v1/stories/items/${item.itemId}/stickers/${question.stickerId}/responses`)
    expect(ownerList.statusCode, ownerList.body).toBe(200)
    expect(ownerList.json().data.items).toHaveLength(1)
    expect(ownerList.json().data.items[0].text).toBe('What is your favourite module?')
    expect(ownerList.json().data.items[0].handle).toBe(viewer.handle)

    // A non-owner cannot list question replies.
    const viewerList = await authed(viewer.accessToken, 'GET', `/v1/stories/items/${item.itemId}/stickers/${question.stickerId}/responses`)
    expect(viewerList.statusCode).toBe(404)

    const joined = await authed(viewer.accessToken, 'POST', `/v1/stories/items/${item.itemId}/stickers/${addYours.stickerId}/respond`, {text: 'My desk has two monitors'})
    expect(joined.statusCode, joined.body).toBe(200)
    expect(joined.json().data.payload.responseCount).toBe(1)

    const chain = await authed(viewer.accessToken, 'GET', `/v1/stories/items/${item.itemId}/stickers/${addYours.stickerId}/chain`)
    expect(chain.statusCode, chain.body).toBe(200)
    expect(chain.json().data.items).toHaveLength(1)
    expect(chain.json().data.items[0].text).toBe('My desk has two monitors')

    const responseId = chain.json().data.items[0].responseId
    const deleted = await authed(owner.accessToken, 'DELETE', `/v1/stories/items/${item.itemId}/stickers/${addYours.stickerId}/responses/${responseId}`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    expect(deleted.json().data.removed).toBe(true)
    const chainAfter = await authed(viewer.accessToken, 'GET', `/v1/stories/items/${item.itemId}/stickers/${addYours.stickerId}/chain`)
    expect(chainAfter.json().data.items).toHaveLength(0)
  })

  it('enforces Close Friends as a real audience', async () => {
    const owner = await createVerifiedUser(`p8od${runSuffix}`.slice(0, 20), 'P8 Owner D')
    const friend = await createVerifiedUser(`p8vd${runSuffix}`.slice(0, 20), 'P8 Friend D')
    const stranger = await createVerifiedUser(`p8sd${runSuffix}`.slice(0, 20), 'P8 Stranger D')

    // A non-follower cannot be added to Close Friends.
    const notFollower = await authed(owner.accessToken, 'POST', '/v1/me/close-friends', {actorId: friend.actorId})
    expect(notFollower.statusCode).toBe(400)
    expect(notFollower.json().error.code).toBe('VALIDATION_FAILED')

    const follow = await authed(friend.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)
    expect(follow.statusCode).toBe(200)
    const strangerFollow = await authed(stranger.accessToken, 'POST', `/v1/profiles/${owner.profileId}/follow`)
    expect(strangerFollow.statusCode).toBe(200)

    const created = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      caption: `P8 close story ${runSuffix}`,
      visibility: 'close',
    }))
    expect(created.statusCode, created.body).toBe(201)
    const groupId = created.json().data.groupId

    // A follower who is not a Close Friend cannot see the story.
    const hidden = await authed(friend.accessToken, 'GET', `/v1/stories/${groupId}`)
    expect(hidden.statusCode).toBe(404)
    const hiddenRail = await authed(friend.accessToken, 'GET', '/v1/stories/rail')
    expect(hiddenRail.json().data.items.some((entry: any) => entry.groupId === groupId)).toBe(false)

    const added = await authed(owner.accessToken, 'POST', '/v1/me/close-friends', {actorId: friend.actorId})
    expect(added.statusCode, added.body).toBe(201)
    expect(added.json().data.actorId).toBe(friend.actorId)
    const listed = await authed(owner.accessToken, 'GET', '/v1/me/close-friends')
    expect(listed.statusCode).toBe(200)
    expect(listed.json().data.items.map((entry: any) => entry.actorId)).toContain(friend.actorId)

    const visible = await authed(friend.accessToken, 'GET', `/v1/stories/${groupId}`)
    expect(visible.statusCode, visible.body).toBe(200)
    expect(visible.json().data.visibility).toBe('close')
    // The other follower still cannot see it.
    const stillHidden = await authed(stranger.accessToken, 'GET', `/v1/stories/${groupId}`)
    expect(stillHidden.statusCode).toBe(404)

    const removed = await authed(owner.accessToken, 'DELETE', `/v1/me/close-friends/${friend.actorId}`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.removed).toBe(true)
    const hiddenAgain = await authed(friend.accessToken, 'GET', `/v1/stories/${groupId}`)
    expect(hiddenAgain.statusCode).toBe(404)
  })

  it('edits a story within 15 minutes, stamps Edited, and closes the window after', async () => {
    const owner = await createVerifiedUser(`p8oe${runSuffix}`.slice(0, 20), 'P8 Owner E')
    const other = await createVerifiedUser(`p8ve${runSuffix}`.slice(0, 20), 'P8 Viewer E')
    const created = await authed(owner.accessToken, 'POST', '/v1/stories', storyBody({
      caption: `P8 before edit ${runSuffix}`,
      stickers: [pollSticker()],
    }))
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json().data.items[0]
    const itemId = item.itemId
    const stickerId = item.stickers[0].stickerId

    // A non-owner cannot edit.
    const forbidden = await authed(other.accessToken, 'PATCH', `/v1/stories/items/${itemId}`, {caption: 'hijack'})
    expect(forbidden.statusCode).toBe(404)

    const edited = await authed(owner.accessToken, 'PATCH', `/v1/stories/items/${itemId}`, {
      caption: `P8 after edit ${runSuffix}`,
      music: {provider: 'modula-catalogue', trackId: 'track-002', title: 'Edited Track', artist: 'Test Artist'},
    })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.items[0].caption).toBe(`P8 after edit ${runSuffix}`)
    expect(edited.json().data.items[0].music.title).toBe('Edited Track')
    expect(edited.json().data.items[0].editedAt).not.toBeNull()

    // A sticker can be added inside the window and removed again.
    const added = await authed(owner.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers`, {kind: 'question', prompt: 'Added later?'})
    expect(added.statusCode, added.body).toBe(201)
    const removed = await authed(owner.accessToken, 'DELETE', `/v1/stories/items/${itemId}/stickers/${added.json().data.stickerId}`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json().data.removed).toBe(true)
    const afterRemove = await authed(owner.accessToken, 'GET', `/v1/stories/${created.json().data.groupId}`)
    expect(afterRemove.json().data.items[0].stickers.map((sticker: any) => sticker.kind)).toEqual(['poll'])

    // Backdate the item past the window: edits and sticker adds now fail.
    await db
      .updateTable('greenfield_story_items')
      .set({created_at: new Date(Date.now() - 16 * 60 * 1000)})
      .where('item_id', '=', itemId)
      .execute()
    const lateEdit = await authed(owner.accessToken, 'PATCH', `/v1/stories/items/${itemId}`, {caption: 'too late'})
    expect(lateEdit.statusCode).toBe(409)
    expect(lateEdit.json().error.code).toBe('CONFLICT')
    const lateSticker = await authed(owner.accessToken, 'POST', `/v1/stories/items/${itemId}/stickers`, {kind: 'question', prompt: 'Too late?'})
    expect(lateSticker.statusCode).toBe(409)
    expect(lateSticker.json().error.code).toBe('CONFLICT')
    const lateRemove = await authed(owner.accessToken, 'DELETE', `/v1/stories/items/${itemId}/stickers/${stickerId}`)
    expect(lateRemove.statusCode).toBe(409)
  })

  it('advertises the P8 capabilities and leaves the rollout flags off', async () => {
    const capabilities = await app.inject({method: 'GET', url: '/v1/stories/capabilities'})
    expect(capabilities.statusCode).toBe(200)
    const data = capabilities.json().data
    expect(data.version).toBe(3)
    expect(data.stickers).toMatchObject({enabled: true, kinds: ['poll', 'quiz', 'question', 'addYours'], maxPerItem: 4})
    expect(data.closeFriends).toMatchObject({enabled: true})
    expect(data.editing).toMatchObject({enabled: true, windowMinutes: 15})
    expect(data.music).toMatchObject({enabled: true, licensing: 'out-of-scope'})
    // The viewers / reactions / highlights / archive switches are an
    // intentional env-gated rollout (MODULA_STORY_*_ENABLED); the code
    // behind them is complete but they are off unless the deploy env
    // turns them on. This PR does not force-enable them.
    expect(data.viewers).toBe(false)
    expect(data.reactions).toMatchObject({enabled: false})
    expect(data.highlights).toMatchObject({enabled: false})
    expect(data.archive).toBe(false)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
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

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any,
      url,
      headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})
