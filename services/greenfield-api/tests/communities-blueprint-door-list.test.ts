import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Finds 512 and 677: a structure-only community blueprint previewed and
// used by the community's own owner/admin, and the organiser's minimal
// door list for one scheduled event. The marker strings are disposable
// test data; asserting they never appear in a preview or door list body
// is the point of several checks below.
const BLOCKED_WORD = 'blockedword7f3a'
const EVENT_LOCATION = '14 Hidden Lane, Exact Town 7f3a'

describeIfDb('Community blueprint and event door list (finds 512, 677)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4068'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4068'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-blueprint-door-${process.pid}`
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

  it('previews structure only, warns plainly, and creates exactly what was reviewed', async () => {
    const owner = await createVerifiedUser(`bown${runSuffix}`.slice(0, 20), 'Blueprint Owner')
    const member = await createVerifiedUser(`bmem${runSuffix}`.slice(0, 20), 'Blueprint Member')
    const outsider = await createVerifiedUser(`bout${runSuffix}`.slice(0, 20), 'Blueprint Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `blueprint-source-${runSuffix}`, name: 'Blueprint Source', category: 'Technology',
      description: 'The source description must not travel.', visibility: 'public',
      membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    expect((await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)

    const settings = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/settings`, {
      expectedVersion: 1, inviteLinksEnabled: true, allowAttachments: false,
      featuredPostsEnabled: true, blockedWords: [BLOCKED_WORD],
    })
    expect(settings.statusCode, settings.body).toBe(200)

    // Members and outsiders do not get a blueprint of someone else's
    // community, and an anonymous caller gets nothing at all.
    expect((await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/blueprint`)).statusCode).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/blueprint`)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: `/v1/communities/${communityId}/blueprint`})).statusCode).toBe(401)

    const preview = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/blueprint`)
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.body).not.toContain(BLOCKED_WORD)
    expect(preview.body).not.toContain('source description')
    expect(preview.body).not.toContain(member.actorId)
    const blueprint = preview.json().data.blueprint
    expect(blueprint).toMatchObject({
      sourceCommunityId: communityId,
      structure: {
        category: 'Technology', visibility: 'public', membershipPolicy: 'open',
        postingPolicy: 'members', inviteLinksEnabled: true, allowAttachments: false,
        featuredPostsEnabled: true, blockedWordCount: 1,
      },
      unavailable: {savedTemplates: true, templateLinks: true, revocation: true, channelsAndCustomRoles: true},
    })
    expect(blueprint.warnings).toEqual(
      expect.arrayContaining(['public_visibility', 'open_membership', 'invite_links_enabled', 'members_can_post']))
    expect(blueprint.excluded).toContain('members')

    // A stale preview cannot be used, and the copy needs its own name.
    const stale = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/blueprint/create`, {
      name: 'Blueprint Copy', expectedSourceVersion: blueprint.sourceVersion,
      expectedSettingsVersion: blueprint.settingsVersion + 1,
    })
    expect(stale.statusCode, stale.body).toBe(409)
    const sameName = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/blueprint/create`, {
      name: 'blueprint source', slug: `blueprint-same-${runSuffix}`,
      expectedSourceVersion: blueprint.sourceVersion, expectedSettingsVersion: blueprint.settingsVersion,
    })
    expect(sameName.statusCode, sameName.body).toBe(400)

    const copy = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/blueprint/create`, {
      name: 'Blueprint Copy', slug: `blueprint-copy-${runSuffix}`,
      expectedSourceVersion: blueprint.sourceVersion, expectedSettingsVersion: blueprint.settingsVersion,
    })
    expect(copy.statusCode, copy.body).toBe(201)
    const copyCommunity = copy.json().data.community
    expect(copyCommunity).toMatchObject({
      name: 'Blueprint Copy', description: '', category: 'Technology', visibility: 'public',
      membershipPolicy: 'open', postingPolicy: 'members', memberCount: 1, featured: false,
    })
    expect(copyCommunity.artwork).toEqual({iconAttachmentId: null, iconUrl: null, coverAttachmentId: null, coverUrl: null})

    // Structure landed; blocked words did not, because nobody opted in.
    const copySettings = await authed(owner.accessToken, 'GET', `/v1/communities/${copyCommunity.id}/settings`)
    expect(copySettings.json().data.settings).toMatchObject({
      inviteLinksEnabled: true, allowAttachments: false, featuredPostsEnabled: true, blockedWords: [],
    })
    const memberships = await db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', copyCommunity.id).execute()
    expect(memberships).toHaveLength(1)
    expect(memberships[0]).toMatchObject({actor_id: owner.actorId, role: 'owner', status: 'active'})

    // The explicit opt-in is the only way blocked words travel.
    const withWords = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/blueprint/create`, {
      name: 'Blueprint Words', slug: `blueprint-words-${runSuffix}`, includeBlockedWords: true,
      expectedSourceVersion: blueprint.sourceVersion, expectedSettingsVersion: blueprint.settingsVersion,
    })
    expect(withWords.statusCode, withWords.body).toBe(201)
    const wordsSettings = await authed(owner.accessToken, 'GET',
      `/v1/communities/${withWords.json().data.community.id}/settings`)
    expect(wordsSettings.json().data.settings.blockedWords).toEqual([BLOCKED_WORD])
  })

  it('keeps a private blueprint invisible outside the community', async () => {
    const owner = await createVerifiedUser(`bpown${runSuffix}`.slice(0, 20), 'Private Blueprint Owner')
    const outsider = await createVerifiedUser(`bpout${runSuffix}`.slice(0, 20), 'Private Blueprint Outsider')
    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `blueprint-private-${runSuffix}`, name: 'Private Blueprint', category: 'Research',
      visibility: 'private', membershipPolicy: 'approval', postingPolicy: 'moderators',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    expect((await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/blueprint`)).statusCode).toBe(404)
    const preview = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/blueprint`)
    expect(preview.json().data.blueprint.structure).toMatchObject({visibility: 'private', discoverable: false})
    expect(preview.json().data.blueprint.warnings).toEqual([])
  })

  it('serves a minimal eligible door list to moderators only, with no fake check-in', async () => {
    const owner = await createVerifiedUser(`down${runSuffix}`.slice(0, 20), 'Door Owner')
    const going = await createVerifiedUser(`dgo${runSuffix}`.slice(0, 20), 'Door Going')
    const second = await createVerifiedUser(`dgo2${runSuffix}`.slice(0, 20), 'Door Second')
    const interested = await createVerifiedUser(`dint${runSuffix}`.slice(0, 20), 'Door Interested')
    const left = await createVerifiedUser(`dleft${runSuffix}`.slice(0, 20), 'Door Left')
    const moderator = await createVerifiedUser(`dmod${runSuffix}`.slice(0, 20), 'Door Moderator')
    const banned = await createVerifiedUser(`dban${runSuffix}`.slice(0, 20), 'Door Banned')
    const restricted = await createVerifiedUser(`dres${runSuffix}`.slice(0, 20), 'Door Restricted')
    const outsider = await createVerifiedUser(`dout${runSuffix}`.slice(0, 20), 'Door Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `door-list-${runSuffix}`, name: 'Door List', category: 'Events',
      visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    for (const person of [going, second, interested, left, moderator, banned, restricted]) {
      expect((await authed(person.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)
    }
    const endsAt = new Date(Date.now() + 176_400_000)
    const event = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Meet-up', startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: endsAt.toISOString(), timezone: 'Europe/London', capacity: 10,
      location: {type: 'inPerson', name: EVENT_LOCATION},
    })
    expect(event.statusCode, event.body).toBe(201)
    const eventId = event.json().data.event.id as string
    const respond = (person: typeof going, response: string) =>
      authed(person.accessToken, 'PUT', `/v1/communities/${communityId}/events/${eventId}/response`, {response})
    expect((await respond(going, 'going')).statusCode).toBe(200)
    expect((await respond(second, 'going')).statusCode).toBe(200)
    expect((await respond(interested, 'interested')).statusCode).toBe(200)
    expect((await respond(left, 'going')).statusCode).toBe(200)
    expect((await respond(banned, 'going')).statusCode).toBe(200)
    expect((await respond(restricted, 'going')).statusCode).toBe(200)
    // No role or moderation route exists yet, so these live membership
    // states are set directly, as in the event-privacy suite.
    await db.updateTable('greenfield_community_memberships').set({role: 'moderator'})
      .where('community_id', '=', communityId).where('actor_id', '=', moderator.actorId).execute()
    await db.updateTable('greenfield_community_memberships').set({status: 'banned', joined_at: null})
      .where('community_id', '=', communityId).where('actor_id', '=', banned.actorId).execute()
    await db.updateTable('greenfield_community_memberships').set({role: 'restricted'})
      .where('community_id', '=', communityId).where('actor_id', '=', restricted.actorId).execute()
    // Leaving after responding removes the person from the door, even
    // though the raw response row still exists.
    expect((await authed(left.accessToken, 'POST', `/v1/communities/${communityId}/leave`, {})).statusCode).toBe(200)

    const doorUrl = `/v1/communities/${communityId}/events/${eventId}/door-list`
    expect((await authed(going.accessToken, 'GET', doorUrl)).statusCode).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', doorUrl)).statusCode).toBe(403)
    expect((await app.inject({method: 'GET', url: doorUrl})).statusCode).toBe(401)

    const list = await authed(owner.accessToken, 'GET', doorUrl)
    expect(list.statusCode, list.body).toBe(200)
    expect(list.body).not.toContain(EVENT_LOCATION)
    expect(list.body).not.toContain(interested.actorId)
    expect(list.body).not.toContain(left.actorId)
    expect(list.body).not.toContain(banned.actorId)
    expect(list.body).not.toContain(restricted.actorId)
    const doorList = list.json().data.doorList
    expect(doorList).toMatchObject({
      communityId, eventId, eventStatus: 'scheduled', capacity: 10, goingCount: 2,
      validUntil: endsAt.toISOString(), nextCursor: null,
      checkIn: {available: false, reason: 'no_check_in_storage'},
    })
    expect(doorList.attendees.map((attendee: any) => attendee.actorId).sort())
      .toEqual([going.actorId, second.actorId].sort())
    for (const attendee of doorList.attendees) {
      expect(Object.keys(attendee).sort()).toEqual(['actorId', 'displayName', 'handle', 'respondedAt'])
    }

    // Cursor pagination walks the same eligible set without repeats.
    const firstPage = (await authed(owner.accessToken, 'GET', `${doorUrl}?limit=1`)).json().data.doorList
    expect(firstPage.attendees).toHaveLength(1)
    expect(firstPage.nextCursor).toBe(firstPage.attendees[0].actorId)
    const secondPage = (await authed(owner.accessToken, 'GET',
      `${doorUrl}?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`)).json().data.doorList
    expect(secondPage.attendees).toHaveLength(1)
    expect(secondPage.attendees[0].actorId).not.toBe(firstPage.attendees[0].actorId)
    expect(secondPage.nextCursor).toBeNull()

    // A moderator, not just the owner, can run the door.
    const moderatorList = await authed(moderator.accessToken, 'GET', doorUrl)
    expect(moderatorList.statusCode, moderatorList.body).toBe(200)
    expect(moderatorList.json().data.doorList.goingCount).toBe(2)
    expect(moderatorList.json().data.doorList.attendees.map((attendee: any) => attendee.actorId).sort())
      .toEqual([going.actorId, second.actorId].sort())

    // Blocks are honoured in both directions, in the page and the count:
    // a block must not let an organiser learn that someone said they are
    // coming, not even through goingCount. The unblocked moderator still
    // sees the full list throughout.
    const blockNow = new Date()
    await db.insertInto('blocks').values({
      id: `door-block-attendee-${runSuffix}`, blocker_actor_id: going.actorId, blocked_actor_id: owner.actorId,
      created_at: blockNow, updated_at: blockNow, deleted_at: null, version: 1,
    }).execute()
    const blockedByAttendee = await authed(owner.accessToken, 'GET', doorUrl)
    expect(blockedByAttendee.statusCode, blockedByAttendee.body).toBe(200)
    expect(blockedByAttendee.body).not.toContain(going.actorId)
    expect(blockedByAttendee.json().data.doorList.goingCount).toBe(1)
    expect(blockedByAttendee.json().data.doorList.attendees.map((attendee: any) => attendee.actorId))
      .toEqual([second.actorId])
    await db.insertInto('blocks').values({
      id: `door-block-caller-${runSuffix}`, blocker_actor_id: owner.actorId, blocked_actor_id: second.actorId,
      created_at: blockNow, updated_at: blockNow, deleted_at: null, version: 1,
    }).execute()
    const blockedBothWays = await authed(owner.accessToken, 'GET', doorUrl)
    expect(blockedBothWays.statusCode, blockedBothWays.body).toBe(200)
    expect(blockedBothWays.body).not.toContain(going.actorId)
    expect(blockedBothWays.body).not.toContain(second.actorId)
    expect(blockedBothWays.json().data.doorList).toMatchObject({goingCount: 0, attendees: []})
    const unblocked = await authed(moderator.accessToken, 'GET', doorUrl)
    expect(unblocked.statusCode, unblocked.body).toBe(200)
    expect(unblocked.json().data.doorList.goingCount).toBe(2)
    expect(unblocked.json().data.doorList.attendees.map((attendee: any) => attendee.actorId).sort())
      .toEqual([going.actorId, second.actorId].sort())

    // An event that has ended has no door either. The times are moved into
    // the past directly, because creation rightly refuses a past event.
    const endedEvent = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Ended meet-up', startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: new Date(Date.now() + 176_400_000).toISOString(), timezone: 'Europe/London', capacity: 10,
      location: {type: 'inPerson', name: EVENT_LOCATION},
    })
    expect(endedEvent.statusCode, endedEvent.body).toBe(201)
    const endedId = endedEvent.json().data.event.id as string
    await db.updateTable('greenfield_community_events')
      .set({starts_at: new Date(Date.now() - 7_200_000), ends_at: new Date(Date.now() - 3_600_000)})
      .where('event_id', '=', endedId).execute()
    expect((await authed(owner.accessToken, 'GET',
      `/v1/communities/${communityId}/events/${endedId}/door-list`)).statusCode).toBe(409)

    // A cancelled event has no door.
    const cancelled = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/events/${eventId}`, {
      expectedVersion: 1, status: 'cancelled',
    })
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect((await authed(owner.accessToken, 'GET', doorUrl)).statusCode).toBe(409)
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

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})
