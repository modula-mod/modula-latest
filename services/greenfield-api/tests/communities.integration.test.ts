import {randomUUID} from 'node:crypto'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('GreenField persistent Communities', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4034'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4034'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-communities-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('supports discover, join, post, vote, RSVP, settings and leave with real persistence', async () => {
    const owner = await createVerifiedUser(`cown${runSuffix}`.slice(0, 20), 'Community Owner')
    const member = await createVerifiedUser(`cmem${runSuffix}`.slice(0, 20), 'Community Member')
    const second = await createVerifiedUser(`csec${runSuffix}`.slice(0, 20), 'Second Member')
    const publicCoverId = await createReadyImage(owner.accessToken, `public-${runSuffix}.png`)

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `modula-builders-${runSuffix}`,
      name: 'Modula Builders',
      description: 'A persistent QA community for people building Modula.',
      category: 'Technology',
      visibility: 'public',
      membershipPolicy: 'open',
      postingPolicy: 'members',
      coverAttachmentId: publicCoverId,
    })
    expect(created.statusCode, created.body).toBe(201)
    const community = created.json().data.community
    expect(community).toMatchObject({
      name: 'Modula Builders', visibility: 'public', discoverable: true,
      memberCount: 1, membership: 'active', viewerRole: 'owner', version: 1,
    })
    const communityId = community.id as string
    const publicCover = await app.inject({method: 'GET', url: `/v1/attachments/${publicCoverId}/content`})
    expect(publicCover.statusCode).toBe(200)

    const discovery = await app.inject({method: 'GET', url: `/v1/communities?query=${encodeURIComponent(`modula-builders-${runSuffix}`)}&limit=1`})
    expect(discovery.statusCode).toBe(200)
    expect(discovery.json().data.items).toHaveLength(1)
    expect(discovery.json().data.items[0].id).toBe(communityId)
    expect(discovery.json().data.hasMore).toBe(false)

    const joins = await Promise.all(Array.from({length: 10}, () => authed(
      member.accessToken, 'POST', `/v1/communities/${communityId}/join`, {},
    )))
    expect(joins.every(response => response.statusCode === 200)).toBe(true)
    expect(new Set(joins.map(response => response.json().data.membership.status))).toEqual(new Set(['active']))
    expect(await db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()).toHaveLength(1)
    expect((await authed(second.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)
    const memberSettings = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/settings`)
    expect(memberSettings.statusCode).toBe(200)
    expect(memberSettings.json().data.settings).toMatchObject({
      canManage: false, membershipPolicy: 'open', postingPolicy: 'members', inviteLinksEnabled: false,
      blockedWords: null,
      notificationPreferences: {notifyMentions: true, weeklyDigest: false, eventReminders: true},
    })
    const memberPreferences = await authed(member.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      notifyMentions: false, weeklyDigest: true, eventReminders: false,
    })
    expect(memberPreferences.statusCode, memberPreferences.body).toBe(200)
    expect(memberPreferences.json().data.settings.version).toBe(memberSettings.json().data.settings.version)
    expect(memberPreferences.json().data.settings.notificationPreferences).toEqual({
      notifyMentions: false, weeklyDigest: true, eventReminders: false,
    })
    const membersPage1 = (await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/members?limit=1`)).json().data
    expect(membersPage1).toMatchObject({hasMore: true})
    const membersPage2 = (await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/members?limit=1&cursor=${encodeURIComponent(membersPage1.nextCursor)}`)).json().data
    expect(membersPage2.items[0].actorId).not.toBe(membersPage1.items[0].actorId)

    const concurrentPosts = await Promise.all(Array.from({length: 8}, () => authed(
      member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
        text: 'A canonical community post.', idempotencyKey: `community-post-${runSuffix}`,
      },
    )))
    expect(concurrentPosts.every(response => response.statusCode === 201)).toBe(true)
    const post = concurrentPosts[0]!
    expect(post.statusCode, post.body).toBe(201)
    expect(post.json().data.item).toMatchObject({communityId, moderationState: 'visible'})
    expect(post.json().data.item.post).toMatchObject({text: 'A canonical community post.', audience: 'public'})
    const postId = post.json().data.item.post.id as string
    expect(await db.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirst()).toMatchObject({
      community_id: communityId, community_moderation_state: 'visible',
    })
    const replay = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'A canonical community post.', idempotencyKey: `community-post-${runSuffix}`,
    })
    expect(replay.statusCode).toBe(201)
    expect(replay.json().data.item.post.id).toBe(postId)
    expect(await db.selectFrom('posts').selectAll().where('community_id', '=', communityId).execute()).toHaveLength(1)
    const mismatchedReplay = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'A changed payload.', idempotencyKey: `community-post-${runSuffix}`,
    })
    expect(mismatchedReplay.statusCode).toBe(409)
    const secondPost = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'A second canonical post for cursor verification.', idempotencyKey: `community-post-owner-${runSuffix}`,
    })
    expect(secondPost.statusCode).toBe(201)
    const postsPage1 = (await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/posts?limit=1`)).json().data
    expect(postsPage1).toMatchObject({hasMore: true})
    const postsPage2 = (await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/posts?limit=1&cursor=${encodeURIComponent(postsPage1.nextCursor)}`)).json().data
    expect(postsPage2.items[0].post.id).not.toBe(postsPage1.items[0].post.id)

    const comment = await authed(owner.accessToken, 'POST', `/v1/posts/${postId}/comments`, {text: 'Existing comments remain usable.'})
    expect(comment.statusCode, comment.body).toBe(201)
    const reaction = await authed(owner.accessToken, 'PUT', `/v1/posts/${postId}/reaction`, {type: 'support'})
    expect(reaction.statusCode, reaction.body).toBe(200)

    const pollCreated = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/polls`, {
      question: 'Which area should we build next?', options: ['Profiles', 'Modules', 'Governance'],
      closesAt: new Date(Date.now() + 86_400_000).toISOString(), allowVoteChanges: true,
      resultsVisibility: 'afterVote',
    })
    expect(pollCreated.statusCode, pollCreated.body).toBe(201)
    const poll = pollCreated.json().data.poll
    expect(poll.totalVotes).toBeNull()
    const pollId = poll.id as string
    const optionId = poll.options[1].id as string
    const pollsPage = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/polls?limit=1`)
    expect(pollsPage.statusCode).toBe(200)
    expect(pollsPage.json().data.items[0].id).toBe(pollId)
    const votes = await Promise.all(Array.from({length: 8}, () => authed(
      member.accessToken, 'PUT', `/v1/communities/${communityId}/polls/${pollId}/vote`, {optionId},
    )))
    expect(votes.every(response => response.statusCode === 200)).toBe(true)
    expect(votes.at(-1)!.json().data.poll).toMatchObject({viewerOptionId: optionId, totalVotes: 1})
    expect(await db.selectFrom('greenfield_community_poll_votes').selectAll()
      .where('poll_id', '=', pollId).where('actor_id', '=', member.actorId).execute()).toHaveLength(1)
    const changedVote = await authed(member.accessToken, 'PUT', `/v1/communities/${communityId}/polls/${pollId}/vote`, {
      optionId: poll.options[2].id,
    })
    expect(changedVote.json().data.poll).toMatchObject({viewerOptionId: poll.options[2].id, totalVotes: 1})

    const invalidTimezone = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Invalid timezone', startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: new Date(Date.now() + 176_400_000).toISOString(),
      timezone: 'Mars/Olympus', location: {type: 'tba'},
    })
    expect(invalidTimezone.statusCode).toBe(400)
    const eventCreated = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Builders QA Gathering', description: 'An isolated QA event.',
      startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: new Date(Date.now() + 176_400_000).toISOString(),
      timezone: 'Europe/London', location: {type: 'online', onlineUrl: 'https://example.invalid/modula-builders'},
      capacity: 2,
    })
    expect(eventCreated.statusCode, eventCreated.body).toBe(201)
    const eventId = eventCreated.json().data.event.id as string
    const eventsPage = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/events?limit=1`)
    expect(eventsPage.statusCode).toBe(200)
    expect(eventsPage.json().data.items[0].id).toBe(eventId)
    const capacityRace = await Promise.all([
      authed(member.accessToken, 'PUT', `/v1/communities/${communityId}/events/${eventId}/response`, {response: 'going'}),
      authed(second.accessToken, 'PUT', `/v1/communities/${communityId}/events/${eventId}/response`, {response: 'going'}),
      authed(owner.accessToken, 'PUT', `/v1/communities/${communityId}/events/${eventId}/response`, {response: 'going'}),
    ])
    expect(capacityRace.map(response => response.statusCode).sort()).toEqual([200, 200, 409])
    const eventReload = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/events/${eventId}`)
    expect(eventReload.json().data.event.goingCount).toBe(2)
    const invalidCapacityReduction = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/events/${eventId}`, {
      expectedVersion: 1, capacity: 1,
    })
    expect(invalidCapacityReduction.statusCode).toBe(409)
    const cancelledEvent = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/events/${eventId}`, {
      expectedVersion: 1, status: 'cancelled',
    })
    expect(cancelledEvent.statusCode).toBe(200)
    expect(cancelledEvent.json().data.event.status).toBe('cancelled')
    expect((await authed(member.accessToken, 'PUT', `/v1/communities/${communityId}/events/${eventId}/response`, {
      response: 'interested',
    })).statusCode).toBe(409)

    const cancelledPoll = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/polls/${pollId}`, {
      expectedVersion: 1, status: 'cancelled',
    })
    expect(cancelledPoll.statusCode).toBe(200)
    expect((await authed(second.accessToken, 'PUT', `/v1/communities/${communityId}/polls/${pollId}/vote`, {
      optionId,
    })).statusCode).toBe(409)

    const settings = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/settings`)
    expect(settings.statusCode).toBe(200)
    const settingsVersion = settings.json().data.settings.version
    const changed = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: settingsVersion, postingPolicy: 'moderators', blockedWords: ['spoiler'],
      allowAttachments: false,
    })
    expect(changed.statusCode, changed.body).toBe(200)
    expect(changed.json().data.settings).toMatchObject({
      canManage: true, membershipPolicy: 'open', postingPolicy: 'moderators', inviteLinksEnabled: false,
      allowAttachments: false, blockedWords: ['spoiler'],
    })
    const policyRevision = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}`)
    expect(policyRevision.json().data.community.version).toBe(2)
    const policyViaCommunity = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}`, {
      expectedVersion: 2, membershipPolicy: 'approval',
    })
    expect(policyViaCommunity.statusCode).toBe(200)
    expect(policyViaCommunity.json().data.community).toMatchObject({membershipPolicy: 'approval', version: 3})
    const staleCrossContractPolicy = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: changed.json().data.settings.version, inviteLinksEnabled: true,
    })
    expect(staleCrossContractPolicy.statusCode).toBe(409)
    const synchronizedSettings = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/settings`)
    expect(synchronizedSettings.json().data.settings).toMatchObject({membershipPolicy: 'approval', version: 3})
    const deniedPost = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'Members can no longer post.', idempotencyKey: `denied-${runSuffix}`,
    })
    expect(deniedPost.statusCode).toBe(403)
    expect((await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/polls`, {
      question: 'Not authorized?', options: ['Yes', 'No'], closesAt: new Date(Date.now() + 86_400_000).toISOString(),
    })).statusCode).toBe(403)
    expect((await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Not authorized', startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 90_000_000).toISOString(), timezone: 'Europe/London', location: {type: 'tba'},
    })).statusCode).toBe(403)

    const leave = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/leave`, {})
    expect(leave.statusCode).toBe(200)
    expect(leave.json().data.left).toBe(true)
    const reloaded = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}`)
    expect(reloaded.json().data.community.membership).toBe('none')
    const ownerLeave = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/leave`, {})
    expect(ownerLeave.statusCode).toBe(409)
  })

  it('fails closed for private communities, banned members and stale writes while preserving social interoperability', async () => {
    const owner = await createVerifiedUser(`pown${runSuffix}`.slice(0, 20), 'Private Owner')
    const member = await createVerifiedUser(`pmem${runSuffix}`.slice(0, 20), 'Private Member')
    const outsider = await createVerifiedUser(`pout${runSuffix}`.slice(0, 20), 'Private Outsider')
    const privateCoverId = await createReadyImage(owner.accessToken, `private-${runSuffix}.png`)

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `private-modula-lab-${runSuffix}`,
      name: 'Private Modula Lab', category: 'Research', visibility: 'private', discoverable: true,
      membershipPolicy: 'approval', postingPolicy: 'members',
      coverAttachmentId: privateCoverId,
    })
    expect(created.statusCode).toBe(201)
    const community = created.json().data.community
    const communityId = community.id as string
    expect(community.discoverable).toBe(false)
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${privateCoverId}/content`})).statusCode).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', `/v1/attachments/${privateCoverId}/content`)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/communities/${communityId}`})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(404)

    const now = new Date()
    await db.insertInto('greenfield_community_memberships').values({
      community_id: communityId, actor_id: member.actorId, role: 'member', status: 'active', joined_at: now,
      notify_mentions: true, weekly_digest: false, event_reminders: true,
      created_at: now, updated_at: now, version: 1,
    }).execute()
    const privateView = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}`)
    expect(privateView.statusCode).toBe(200)
    expect((await authed(member.accessToken, 'GET', `/v1/attachments/${privateCoverId}/content`)).statusCode).toBe(200)

    const post = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'Private canonical community post.', idempotencyKey: `private-post-${runSuffix}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    const postId = post.json().data.item.post.id as string
    expect(post.json().data.item.post.audience).toBe('private')
    expect((await authed(outsider.accessToken, 'GET', `/v1/posts/${postId}`)).statusCode).toBe(404)
    expect((await authed(member.accessToken, 'GET', `/v1/posts/${postId}`)).statusCode).toBe(200)
    expect((await authed(member.accessToken, 'POST', `/v1/posts/${postId}/comments`, {text: 'Private member comment'})).statusCode).toBe(201)
    expect((await authed(member.accessToken, 'PUT', `/v1/posts/${postId}/reaction`, {type: 'insightful'})).statusCode).toBe(200)

    const settings = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/settings`)
    const version = settings.json().data.settings.version
    expect((await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: version, reactionsEnabled: false, blockedWords: ['secret'],
    })).statusCode).toBe(200)
    const disabledReaction = await authed(member.accessToken, 'PUT', `/v1/posts/${postId}/reaction`, {type: 'fire'})
    expect(disabledReaction.statusCode).toBe(403)
    const blockedEdit = await authed(member.accessToken, 'PATCH', `/v1/posts/${postId}`, {
      text: 'This edit contains the secret term.', expectedVersion: 1,
    })
    expect(blockedEdit.statusCode).toBe(400)
    expect((await authed(member.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: version + 1, reactionsEnabled: true,
    })).statusCode).toBe(403)
    expect((await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      inviteLinksEnabled: true,
    })).statusCode).toBe(400)

    const current = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}`)
    const staleVersion = current.json().data.community.version
    const firstUpdate = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}`, {
      expectedVersion: staleVersion, description: 'One accepted update.',
    })
    expect(firstUpdate.statusCode).toBe(200)
    const staleUpdate = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}`, {
      expectedVersion: staleVersion, description: 'A stale overwrite.',
    })
    expect(staleUpdate.statusCode).toBe(409)

    await db.updateTable('greenfield_community_memberships').set({role: 'restricted'})
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()
    const restricted = await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'Restricted members cannot post.', idempotencyKey: `restricted-${runSuffix}`,
    })
    expect(restricted.statusCode).toBe(403)
    await db.updateTable('greenfield_community_memberships').set({role: 'member', status: 'banned', joined_at: null})
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()
    expect((await authed(member.accessToken, 'GET', `/v1/communities/${communityId}`)).statusCode).toBe(404)
  })

  it('rejects unauthenticated mutations, unknown privileged fields and invalid ownership transitions', async () => {
    const owner = await createVerifiedUser(`sown${runSuffix}`.slice(0, 20), 'Security Owner')
    const noAuth = await app.inject({method: 'POST', url: '/v1/communities', payload: {name: 'No Auth', category: 'QA'}})
    expect(noAuth.statusCode).toBe(401)
    const forged = await authed(owner.accessToken, 'POST', '/v1/communities', {
      name: 'Forged Owner', category: 'QA', ownerActorId: randomUUID(), featured: true,
    })
    expect(forged.statusCode).toBe(400)
    const malformed = await authed(owner.accessToken, 'POST', '/v1/communities', {name: '', category: ''})
    expect(malformed.statusCode).toBe(400)
  })


  it('lets moderators settle approval-policy join requests, and nobody else', async () => {
    const owner = await createVerifiedUser(`aown${runSuffix}`.slice(0, 20), 'Approval Owner')
    const moderator = await createVerifiedUser(`amod${runSuffix}`.slice(0, 20), 'Approval Moderator')
    const first = await createVerifiedUser(`afir${runSuffix}`.slice(0, 20), 'First Requester')
    const second = await createVerifiedUser(`asec${runSuffix}`.slice(0, 20), 'Second Requester')
    const outsider = await createVerifiedUser(`aout${runSuffix}`.slice(0, 20), 'Approval Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `approval-lab-${runSuffix}`, name: 'Approval Lab', category: 'Research',
      visibility: 'public', membershipPolicy: 'approval', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    const requestsUrl = `/v1/communities/${communityId}/membership-requests`

    // A moderator is a real active membership, as the private test seeds one.
    const seededAt = new Date()
    await db.insertInto('greenfield_community_memberships').values({
      community_id: communityId, actor_id: moderator.actorId, role: 'moderator', status: 'active',
      joined_at: seededAt, notify_mentions: true, weekly_digest: false, event_reminders: true,
      created_at: seededAt, updated_at: seededAt, version: 1,
    }).execute()

    for (const requester of [first, second]) {
      const joined = await authed(requester.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})
      expect(joined.statusCode, joined.body).toBe(200)
      expect(joined.json().data.membership.status).toBe('pending')
    }
    // Pending is not membership: no posting, and the queue is not theirs to read.
    expect((await authed(first.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'Too soon.', idempotencyKey: `approval-early-${runSuffix}`,
    })).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: requestsUrl})).statusCode).toBe(401)
    expect((await authed(first.accessToken, 'GET', requestsUrl)).statusCode).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', requestsUrl)).statusCode).toBe(403)
    expect((await authed(first.accessToken, 'PUT', `${requestsUrl}/${first.actorId}`, {decision: 'approved', expectedVersion: 1})).statusCode).toBe(403)

    // Oldest first, one per page, with only the minimal identity projection.
    const page1 = (await authed(moderator.accessToken, 'GET', `${requestsUrl}?limit=1`)).json().data
    expect(page1.hasMore).toBe(true)
    expect(page1.items[0].actorId).toBe(first.actorId)
    expect(Object.keys(page1.items[0].requester).sort()).toEqual(['avatarUri', 'displayName', 'handle'])
    expect(page1.items[0].requester.displayName).toBe('First Requester')
    const page2 = (await authed(owner.accessToken, 'GET', `${requestsUrl}?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json().data
    expect(page2.items.map((item: any) => item.actorId)).toEqual([second.actorId])
    expect(page2.hasMore).toBe(false)
    expect((await authed(owner.accessToken, 'GET', `${requestsUrl}?cursor=not-a-cursor`)).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'GET', `${requestsUrl}?limit=51`)).statusCode).toBe(400)

    // Racing approvals of the version the queue showed settle once and
    // every caller sees the same membership, one version on.
    const firstVersion = page1.items[0].version as number
    const approvals = await Promise.all(Array.from({length: 6}, () => authed(
      moderator.accessToken, 'PUT', `${requestsUrl}/${first.actorId}`, {decision: 'approved', expectedVersion: firstVersion},
    )))
    expect(approvals.every(response => response.statusCode === 200)).toBe(true)
    const settled = approvals.map(response => response.json().data.membership)
    expect(new Set(settled.map((item: any) => item.version))).toEqual(new Set([firstVersion + 1]))
    expect(settled[0]).toMatchObject({communityId, actorId: first.actorId, decision: 'approved', status: 'active', role: 'member'})
    expect(settled[0].joinedAt).not.toBeNull()
    // The opposite decision on a settled request removes nobody.
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${first.actorId}`, {decision: 'declined', expectedVersion: firstVersion})).statusCode).toBe(409)
    const post = await authed(first.accessToken, 'POST', `/v1/communities/${communityId}/posts`, {
      text: 'Approved and posting.', idempotencyKey: `approval-post-${runSuffix}`,
    })
    expect(post.statusCode, post.body).toBe(201)
    const members = (await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/members?limit=50`)).json().data
    expect(members.items.map((item: any) => item.actorId)).toContain(first.actorId)

    // A decline is not a ban: the requester may ask again, as a fresh request.
    const secondVersion = page2.items[0].version as number
    const declined = await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'declined', expectedVersion: secondVersion})
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data.membership).toMatchObject({decision: 'declined', status: 'left', joinedAt: null, version: secondVersion + 1})
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'declined', expectedVersion: secondVersion})).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: secondVersion})).statusCode).toBe(409)
    expect((await authed(owner.accessToken, 'GET', requestsUrl)).json().data.items).toEqual([])
    const askedAgain = await authed(second.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})
    expect(askedAgain.json().data.membership).toMatchObject({status: 'pending', version: secondVersion + 2})
    // The lost-response retry of the old decline, and any other version
    // than the one the queue now shows, settles nothing: the renewed
    // request is still pending at its own version afterwards.
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'declined', expectedVersion: secondVersion})).statusCode).toBe(409)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: secondVersion + 3})).statusCode).toBe(409)
    const queue = (await authed(owner.accessToken, 'GET', requestsUrl)).json().data
    expect(queue.items.map((item: any) => [item.actorId, item.version])).toEqual([[second.actorId, secondVersion + 2]])
    const renewedVersion = queue.items[0].version as number

    // Identities that never asked, banned identities and malformed decisions fail closed.
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${outsider.actorId}`, {decision: 'approved', expectedVersion: 1})).statusCode).toBe(404)
    await db.updateTable('greenfield_community_memberships').set({status: 'banned', joined_at: null})
      .where('community_id', '=', communityId).where('actor_id', '=', second.actorId).execute()
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: renewedVersion})).statusCode).toBe(409)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'maybe', expectedVersion: renewedVersion})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: renewedVersion, role: 'admin'})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved'})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: 0})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${second.actorId}`, {decision: 'approved', expectedVersion: 1.5})).statusCode).toBe(400)
    expect((await app.inject({method: 'PUT', url: `${requestsUrl}/${second.actorId}`, payload: {decision: 'approved', expectedVersion: renewedVersion}})).statusCode).toBe(401)

    // One audit-grade event per real transition, none for the replays
    // or the stale retry.
    const events = await db.selectFrom('greenfield_domain_events').select(['event_type', 'aggregate_id'])
      .where('event_type', 'in', ['community.membership-approved', 'community.membership-declined'])
      .where('aggregate_id', 'in', [`${communityId}:${first.actorId}`, `${communityId}:${second.actorId}`]).execute()
    expect(events.map(row => row.event_type).sort()).toEqual(['community.membership-approved', 'community.membership-declined'])
  })

  it('refuses decisions on withdrawn, already settled and deleted identities', async () => {
    const owner = await createVerifiedUser(`vown${runSuffix}`.slice(0, 20), 'Version Owner')
    const withdrawer = await createVerifiedUser(`vwdr${runSuffix}`.slice(0, 20), 'Withdrawn Requester')
    const deleted = await createVerifiedUser(`vdel${runSuffix}`.slice(0, 20), 'Deleted Requester')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `approval-versions-${runSuffix}`, name: 'Approval Versions', category: 'Research',
      visibility: 'public', membershipPolicy: 'approval', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    const requestsUrl = `/v1/communities/${communityId}/membership-requests`

    // An already-active membership is not a settled request, even one
    // version past the version named: the owner's preference change
    // moves their membership on exactly as an approval would, and no
    // recorded decision put it there.
    expect((await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {notifyMentions: false})).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${owner.actorId}`, {decision: 'approved', expectedVersion: 1})).statusCode).toBe(409)

    // Withdrawing lands on the same left version a decline would, so
    // the version alone must not pass it off as one.
    const asked = await authed(withdrawer.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})
    expect(asked.json().data.membership.status).toBe('pending')
    const askedVersion = (await authed(owner.accessToken, 'GET', requestsUrl)).json().data.items[0].version as number
    expect((await authed(withdrawer.accessToken, 'POST', `/v1/communities/${communityId}/leave`, {})).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${withdrawer.actorId}`, {decision: 'declined', expectedVersion: askedVersion})).statusCode).toBe(409)

    // Asking again is a new request at a new version: the decision
    // made on the withdrawn one settles nothing, the decision made on
    // this one replays only until the membership moves on.
    const askedAgain = await authed(withdrawer.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})
    expect(askedAgain.json().data.membership).toMatchObject({status: 'pending', version: askedVersion + 2})
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${withdrawer.actorId}`, {decision: 'declined', expectedVersion: askedVersion})).statusCode).toBe(409)
    const approved = await authed(owner.accessToken, 'PUT', `${requestsUrl}/${withdrawer.actorId}`, {decision: 'approved', expectedVersion: askedVersion + 2})
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json().data.membership).toMatchObject({status: 'active', version: askedVersion + 3})
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${withdrawer.actorId}`, {decision: 'approved', expectedVersion: askedVersion + 2})).statusCode).toBe(200)
    expect((await authed(withdrawer.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {weeklyDigest: true})).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${withdrawer.actorId}`, {decision: 'approved', expectedVersion: askedVersion + 2})).statusCode).toBe(409)

    // Account deletion soft-deletes the profile and the actor and
    // leaves the pending membership behind. The queue hides it, and a
    // moderator who knows the actor id and the exact version still
    // decides nothing.
    const deletedAsk = await authed(deleted.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})
    expect(deletedAsk.json().data.membership.status).toBe('pending')
    const deletedVersion = (await authed(owner.accessToken, 'GET', requestsUrl)).json().data.items[0].version as number
    const deletedAt = new Date()
    await db.updateTable('profiles').set({deleted_at: deletedAt, updated_at: deletedAt})
      .where('actor_id', '=', deleted.actorId).execute()
    await db.updateTable('actors').set({deleted_at: deletedAt, updated_at: deletedAt})
      .where('id', '=', deleted.actorId).execute()
    expect((await authed(owner.accessToken, 'GET', requestsUrl)).json().data.items).toEqual([])
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${deleted.actorId}`, {decision: 'approved', expectedVersion: deletedVersion})).statusCode).toBe(404)
    expect((await authed(owner.accessToken, 'PUT', `${requestsUrl}/${deleted.actorId}`, {decision: 'declined', expectedVersion: deletedVersion})).statusCode).toBe(404)
    const leftBehind = await db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', deleted.actorId).executeTakeFirstOrThrow()
    expect(leftBehind).toMatchObject({status: 'pending', version: deletedVersion, joined_at: null})

    // The one real decision is the one recorded event.
    const events = await db.selectFrom('greenfield_domain_events').select(['event_type', 'aggregate_id', 'aggregate_version'])
      .where('event_type', 'in', ['community.membership-approved', 'community.membership-declined'])
      .where('aggregate_id', 'in', [`${communityId}:${owner.actorId}`, `${communityId}:${withdrawer.actorId}`, `${communityId}:${deleted.actorId}`]).execute()
    expect(events).toEqual([{
      event_type: 'community.membership-approved',
      aggregate_id: `${communityId}:${withdrawer.actorId}`,
      aggregate_version: askedVersion + 3,
    }])
    const audits = await db.selectFrom('audit_events').select(['event_type', 'resource_id'])
      .where('event_type', 'in', ['community.membership-approved', 'community.membership-declined'])
      .where('resource_id', 'in', [`${communityId}:${owner.actorId}`, `${communityId}:${withdrawer.actorId}`, `${communityId}:${deleted.actorId}`]).execute()
    expect(audits).toEqual([{event_type: 'community.membership-approved', resource_id: `${communityId}:${withdrawer.actorId}`}])
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({
      method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = me.json().data.accountId as string
    const profile = await db.selectFrom('actors').innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id']).where('actors.account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  async function createReadyImage(accessToken: string, filename: string): Promise<string> {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
    const created = await authed(accessToken, 'POST', '/v1/attachments/uploads', {
      filename, mimeType: 'image/png', size: png.length,
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({
      method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${accessToken}`, 'content-type': 'application/octet-stream'},
      payload: png,
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    return session.attachmentId
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})
