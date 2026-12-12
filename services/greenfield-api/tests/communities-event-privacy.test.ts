import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// SCREEN-COMMUNITIES slice 3: a public community's event title, time and
// location type stay public, but the meeting link and the exact location
// name are for active members only. The strings below are disposable test
// data; asserting they never appear anywhere in a redacted response body
// (not just that two fields are null) is the point of the suite.
const ONLINE_URL = 'https://meet.example.invalid/members-only-room-7f3a'
const ONLINE_NAME = 'Members only video room 7f3a'
const IN_PERSON_NAME = '14 Hidden Lane, Exact Town 7f3a'
const PRIVATE_URL = 'https://meet.example.invalid/private-community-room-9b1c'

describeIfDb('Community event link and location privacy', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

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
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-event-privacy-${process.pid}`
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

  it('keeps public event links and exact locations for active members only', async () => {
    const owner = await createVerifiedUser(`eown${runSuffix}`.slice(0, 20), 'Event Owner')
    const member = await createVerifiedUser(`emem${runSuffix}`.slice(0, 20), 'Event Member')
    const outsider = await createVerifiedUser(`eout${runSuffix}`.slice(0, 20), 'Event Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `event-privacy-${runSuffix}`,
      name: 'Event Privacy',
      description: 'A public community whose event details are not all public.',
      category: 'Technology',
      visibility: 'public',
      membershipPolicy: 'open',
      postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    expect((await authed(member.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)

    const startsAt = new Date(Date.now() + 172_800_000).toISOString()
    const online = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Builders call', description: 'A call for members.',
      startsAt, endsAt: new Date(Date.now() + 176_400_000).toISOString(),
      timezone: 'Europe/London',
      location: {type: 'online', name: ONLINE_NAME, onlineUrl: ONLINE_URL},
    })
    expect(online.statusCode, online.body).toBe(201)
    // The creator is an active member, so the create response is complete.
    expect(online.json().data.event.location).toEqual({type: 'online', name: ONLINE_NAME, onlineUrl: ONLINE_URL})
    const onlineId = online.json().data.event.id as string

    const inPerson = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Builders meet-up', description: 'A meet-up for members.',
      startsAt: new Date(Date.now() + 259_200_000).toISOString(),
      endsAt: new Date(Date.now() + 262_800_000).toISOString(),
      timezone: 'Europe/London',
      location: {type: 'inPerson', name: IN_PERSON_NAME},
    })
    expect(inPerson.statusCode, inPerson.body).toBe(201)
    const inPersonId = inPerson.json().data.event.id as string

    // Anonymous and signed-in non-member: list and detail agree, the event
    // itself stays discoverable, and no protected string is anywhere in
    // the response body.
    for (const response of [
      await app.inject({method: 'GET', url: `/v1/communities/${communityId}/events`}),
      await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events`),
    ]) {
      expect(response.statusCode, response.body).toBe(200)
      expect(response.body).not.toContain(ONLINE_URL)
      expect(response.body).not.toContain(ONLINE_NAME)
      expect(response.body).not.toContain(IN_PERSON_NAME)
      const items = response.json().data.items
      expect(items.map((item: {id: string}) => item.id)).toEqual([onlineId, inPersonId])
      expect(items[0]).toMatchObject({
        title: 'Builders call', startsAt, timezone: 'Europe/London', status: 'scheduled',
        location: {type: 'online', name: null, onlineUrl: null},
      })
      expect(items[1]).toMatchObject({
        title: 'Builders meet-up',
        location: {type: 'inPerson', name: null, onlineUrl: null},
      })
    }
    const outsiderDetail = await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events/${onlineId}`)
    expect(outsiderDetail.statusCode).toBe(200)
    expect(outsiderDetail.body).not.toContain(ONLINE_URL)
    expect(outsiderDetail.json().data.event.location).toEqual({type: 'online', name: null, onlineUrl: null})

    // An active member sees both, in list and detail.
    const memberList = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/events`)
    expect(memberList.statusCode, memberList.body).toBe(200)
    expect(memberList.json().data.items[0].location).toEqual({type: 'online', name: ONLINE_NAME, onlineUrl: ONLINE_URL})
    expect(memberList.json().data.items[1].location).toEqual({type: 'inPerson', name: IN_PERSON_NAME, onlineUrl: null})
    const memberDetail = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/events/${inPersonId}`)
    expect(memberDetail.json().data.event.location).toEqual({type: 'inPerson', name: IN_PERSON_NAME, onlineUrl: null})

    // Pending, banned and left are not active membership, however the row
    // got there. These statuses are set directly because no approval or
    // moderation route exists yet (the audit's slices 1-2).
    const now = new Date()
    await db.insertInto('greenfield_community_memberships').values({
      community_id: communityId, actor_id: outsider.actorId, role: 'member', status: 'pending', joined_at: null,
      notify_mentions: true, weekly_digest: false, event_reminders: true,
      created_at: now, updated_at: now, version: 1,
    }).execute()
    for (const status of ['pending', 'banned', 'left'] as const) {
      await db.updateTable('greenfield_community_memberships').set({status})
        .where('community_id', '=', communityId).where('actor_id', '=', outsider.actorId).execute()
      const response = await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events/${onlineId}`)
      expect(response.statusCode, status).toBe(200)
      expect(response.body, status).not.toContain(ONLINE_URL)
      expect(response.json().data.event.location, status).toEqual({type: 'online', name: null, onlineUrl: null})
    }

    // A restricted member is not an active member for any other purpose in
    // this service (requireActiveMembership), and not for this one either.
    await db.updateTable('greenfield_community_memberships').set({role: 'restricted'})
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()
    const restricted = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/events/${onlineId}`)
    expect(restricted.statusCode).toBe(200)
    expect(restricted.body).not.toContain(ONLINE_URL)
    await db.updateTable('greenfield_community_memberships').set({role: 'member'})
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()

    // Cancellation changes the status, not the audience: a cancelled event
    // still does not hand its link to non-members, and members can still
    // see what was cancelled.
    const cancelled = await authed(owner.accessToken, 'PATCH', `/v1/communities/${communityId}/events/${onlineId}`, {
      expectedVersion: 1, status: 'cancelled',
    })
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.event).toMatchObject({
      status: 'cancelled', location: {type: 'online', name: ONLINE_NAME, onlineUrl: ONLINE_URL},
    })
    const cancelledOutsider = await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events/${onlineId}`)
    expect(cancelledOutsider.statusCode).toBe(200)
    expect(cancelledOutsider.body).not.toContain(ONLINE_URL)
    expect(cancelledOutsider.json().data.event).toMatchObject({
      status: 'cancelled', location: {type: 'online', name: null, onlineUrl: null},
    })
    const cancelledList = await app.inject({method: 'GET', url: `/v1/communities/${communityId}/events`})
    expect(cancelledList.body).not.toContain(ONLINE_URL)
    expect(cancelledList.body).not.toContain(IN_PERSON_NAME)
  })

  it('keeps a private community event invisible outside it and complete inside it', async () => {
    const owner = await createVerifiedUser(`pown${runSuffix}`.slice(0, 20), 'Private Event Owner')
    const member = await createVerifiedUser(`pmem${runSuffix}`.slice(0, 20), 'Private Event Member')
    const outsider = await createVerifiedUser(`pout${runSuffix}`.slice(0, 20), 'Private Event Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `private-event-privacy-${runSuffix}`,
      name: 'Private Event Privacy', category: 'Research', visibility: 'private',
      membershipPolicy: 'approval', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string

    const now = new Date()
    await db.insertInto('greenfield_community_memberships').values({
      community_id: communityId, actor_id: member.actorId, role: 'member', status: 'active', joined_at: now,
      notify_mentions: true, weekly_digest: false, event_reminders: true,
      created_at: now, updated_at: now, version: 1,
    }).execute()

    const event = await authed(owner.accessToken, 'POST', `/v1/communities/${communityId}/events`, {
      title: 'Private call',
      startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      endsAt: new Date(Date.now() + 176_400_000).toISOString(),
      timezone: 'Europe/London', location: {type: 'online', onlineUrl: PRIVATE_URL},
    })
    expect(event.statusCode, event.body).toBe(201)
    const eventId = event.json().data.event.id as string

    for (const response of [
      await app.inject({method: 'GET', url: `/v1/communities/${communityId}/events`}),
      await app.inject({method: 'GET', url: `/v1/communities/${communityId}/events/${eventId}`}),
      await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events`),
      await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/events/${eventId}`),
    ]) {
      expect(response.statusCode).toBe(404)
      expect(response.body).not.toContain(PRIVATE_URL)
      expect(response.body).not.toContain('Private call')
    }

    const memberDetail = await authed(member.accessToken, 'GET', `/v1/communities/${communityId}/events/${eventId}`)
    expect(memberDetail.statusCode, memberDetail.body).toBe(200)
    expect(memberDetail.json().data.event.location).toEqual({type: 'online', name: null, onlineUrl: PRIVATE_URL})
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
