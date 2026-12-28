import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {icsFold, parseWindow} from '../src/domains/communities/event-schedule.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Finds 988 + 973: organiser-only event conflicts computed from the real
// schedule, and the caller's own re-authorised schedule + iCal export.
// The room name and meeting link are member-only data; asserting they
// never reach a non-organiser or a former member is the point.
const ROOM = 'Room One 7f3a'
const MEET = 'https://meet.example.invalid/schedule-room-7f3a'
const WINDOW = 'from=2027-03-01T00%3A00%3A00.000Z&to=2027-03-08T00%3A00%3A00.000Z'

describe('event schedule units', () => {
  it('bounds the window and folds iCal lines at 75 octets', () => {
    expect(() => parseWindow('2027-03-02T00:00:00Z', '2027-03-01T00:00:00Z')).toThrow()
    expect(() => parseWindow('2027-01-01T00:00:00Z', '2028-06-01T00:00:00Z')).toThrow()
    const folded = icsFold(`SUMMARY:${'é'.repeat(80)}`)
    for (const line of folded.split('\r\n')) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75)
    }
    expect(folded.replace(/\r\n /g, '')).toBe(`SUMMARY:${'é'.repeat(80)}`)
  })
})

describeIfDb('Event conflicts and personal schedule', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4073'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4073'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-event-schedule-${process.pid}`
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

  it('lists real clashes for organisers only, and a schedule that follows membership', async () => {
    const owner = await createVerifiedUser(`sown${runSuffix}`.slice(0, 20), 'Schedule Owner')
    const moderator = await createVerifiedUser(`smod${runSuffix}`.slice(0, 20), 'Schedule Moderator')
    const member = await createVerifiedUser(`smem${runSuffix}`.slice(0, 20), 'Schedule Member')
    const outsider = await createVerifiedUser(`sout${runSuffix}`.slice(0, 20), 'Schedule Outsider')

    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `event-schedule-${runSuffix}`, name: 'Event Schedule', category: 'Technology',
      visibility: 'public', membershipPolicy: 'open', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    for (const user of [moderator, member]) {
      expect((await authed(user.accessToken, 'POST', `/v1/communities/${communityId}/join`, {})).statusCode).toBe(200)
    }
    await db.updateTable('greenfield_community_memberships').set({role: 'moderator'})
      .where('community_id', '=', communityId).where('actor_id', '=', moderator.actorId).execute()

    async function makeEvent(token: string, body: Record<string, unknown>) {
      const response = await authed(token, 'POST', `/v1/communities/${communityId}/events`, {
        timezone: 'Europe/London', ...body,
      })
      expect(response.statusCode, response.body).toBe(201)
      return response.json().data.event
    }

    const alpha = await makeEvent(owner.accessToken, {
      title: 'Alpha, beta; gamma', description: 'First session.',
      startsAt: '2027-03-02T10:00:00.000Z', endsAt: '2027-03-02T12:00:00.000Z',
      location: {type: 'inPerson', name: ROOM},
    })
    // Same organiser, same room under different spacing/case, overlapping.
    const beta = await makeEvent(owner.accessToken, {
      title: 'Beta session',
      startsAt: '2027-03-02T11:00:00.000Z', endsAt: '2027-03-02T13:00:00.000Z',
      location: {type: 'inPerson', name: 'room  one 7F3A'},
    })
    // Overlapping, but a different organiser in a different place: fine.
    const other = await makeEvent(moderator.accessToken, {
      title: 'Parallel track',
      startsAt: '2027-03-02T11:30:00.000Z', endsAt: '2027-03-02T12:30:00.000Z',
      location: {type: 'online', onlineUrl: MEET},
    })
    // Starts exactly when alpha ends (no clash with alpha), clashes with beta.
    const delta = await makeEvent(owner.accessToken, {
      title: 'Delta session',
      startsAt: '2027-03-02T12:00:00.000Z', endsAt: '2027-03-02T13:00:00.000Z',
      location: {type: 'inPerson', name: ROOM},
    })
    // Cancelled events never conflict.
    const cancelled = await makeEvent(owner.accessToken, {
      title: 'Cancelled session',
      startsAt: '2027-03-02T10:30:00.000Z', endsAt: '2027-03-02T11:30:00.000Z',
      location: {type: 'inPerson', name: ROOM},
    })
    const cancel = await authed(owner.accessToken, 'PATCH',
      `/v1/communities/${communityId}/events/${cancelled.id}`, {expectedVersion: 1, status: 'cancelled'})
    expect(cancel.statusCode, cancel.body).toBe(200)

    // Anonymous 401; member and outsider 403, with no member-only strings.
    expect((await app.inject({method: 'GET', url: `/v1/communities/${communityId}/event-conflicts?${WINDOW}`})).statusCode).toBe(401)
    for (const user of [member, outsider]) {
      const denied = await authed(user.accessToken, 'GET', `/v1/communities/${communityId}/event-conflicts?${WINDOW}`)
      expect(denied.statusCode, denied.body).toBe(403)
      expect(denied.body).not.toContain(ROOM)
      expect(denied.body).not.toContain(MEET)
    }

    const conflicts = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/event-conflicts?${WINDOW}`)
    expect(conflicts.statusCode, conflicts.body).toBe(200)
    const data = conflicts.json().data
    expect(data.eventCount).toBe(4)
    expect(data.conflicts.map((c: any) => c.events.map((e: any) => e.id))).toEqual([
      [alpha.id, beta.id],
      [beta.id, delta.id],
    ])
    expect(data.conflicts[0].reasons).toEqual(['sameOrganiser', 'samePlace'])
    expect(data.conflicts[0].overlapStartsAt).toBe('2027-03-02T11:00:00.000Z')
    expect(data.conflicts[0].overlapEndsAt).toBe('2027-03-02T12:00:00.000Z')
    expect(data.conflicts[0].events[0].version).toBe(1)
    // A moderator sees the same list; a bad window is refused.
    expect((await authed(moderator.accessToken, 'GET', `/v1/communities/${communityId}/event-conflicts?${WINDOW}`)).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'GET',
      `/v1/communities/${communityId}/event-conflicts?from=2027-03-08T00%3A00%3A00.000Z&to=2027-03-01T00%3A00%3A00.000Z`)).statusCode).toBe(400)

    // The star is the real response. Going-vs-going clashes only.
    for (const [eventId, response] of [[alpha.id, 'going'], [beta.id, 'going'], [other.id, 'interested']] as const) {
      const put = await authed(member.accessToken, 'PUT',
        `/v1/communities/${communityId}/events/${eventId}/response`, {response})
      expect(put.statusCode, put.body).toBe(200)
    }
    const schedule = await authed(member.accessToken, 'GET', `/v1/me/event-schedule?${WINDOW}`)
    expect(schedule.statusCode, schedule.body).toBe(200)
    expect(schedule.json().data.items.map((i: any) => [i.id, i.viewerResponse, i.communityName])).toEqual([
      [alpha.id, 'going', 'Event Schedule'],
      [beta.id, 'going', 'Event Schedule'],
      [other.id, 'interested', 'Event Schedule'],
    ])
    expect(schedule.json().data.clashes).toEqual([{
      overlapStartsAt: '2027-03-02T11:00:00.000Z',
      overlapEndsAt: '2027-03-02T12:00:00.000Z',
      eventIds: [alpha.id, beta.id],
    }])
    // Nobody else's schedule contains the member's picks.
    const outsiderSchedule = await authed(outsider.accessToken, 'GET', `/v1/me/event-schedule?${WINDOW}`)
    expect(outsiderSchedule.json().data.items).toEqual([])

    const ics = await authed(member.accessToken, 'GET', `/v1/me/event-schedule/ics?${WINDOW}`)
    expect(ics.statusCode, ics.body).toBe(200)
    expect(ics.headers['content-type']).toContain('text/calendar')
    expect(ics.body).toContain('\r\n')
    expect(ics.body).toContain(`UID:${alpha.id}@modula.digital`)
    expect(ics.body).toContain('SUMMARY:Alpha\\, beta\\; gamma')
    expect(ics.body).toContain('DTSTART:20270302T100000Z')
    expect(ics.body).toContain('STATUS:TENTATIVE')
    expect(ics.body).toContain(MEET)
    expect(ics.body).not.toContain('Cancelled session')

    // Editing beta away resolves both conflicts — nothing is stored.
    const moved = await authed(owner.accessToken, 'PATCH',
      `/v1/communities/${communityId}/events/${beta.id}`,
      {expectedVersion: 1, startsAt: '2027-03-04T11:00:00.000Z', endsAt: '2027-03-04T13:00:00.000Z'})
    expect(moved.statusCode, moved.body).toBe(200)
    const resolved = await authed(owner.accessToken, 'GET', `/v1/communities/${communityId}/event-conflicts?${WINDOW}`)
    expect(resolved.json().data.conflicts).toEqual([])

    // Leaving the community removes its events and links at once.
    await db.updateTable('greenfield_community_memberships').set({status: 'left'})
      .where('community_id', '=', communityId).where('actor_id', '=', member.actorId).execute()
    const afterLeaving = await authed(member.accessToken, 'GET', `/v1/me/event-schedule?${WINDOW}`)
    expect(afterLeaving.json().data.items).toEqual([])
    const icsAfter = await authed(member.accessToken, 'GET', `/v1/me/event-schedule/ics?${WINDOW}`)
    expect(icsAfter.body).not.toContain(ROOM)
    expect(icsAfter.body).not.toContain(MEET)
    expect(icsAfter.body).not.toContain('Alpha')
  })

  it('answers 404 for a private community to non-members', async () => {
    const owner = await createVerifiedUser(`pown${runSuffix}`.slice(0, 20), 'Private Schedule Owner')
    const outsider = await createVerifiedUser(`pout${runSuffix}`.slice(0, 20), 'Private Schedule Outsider')
    const created = await authed(owner.accessToken, 'POST', '/v1/communities', {
      slug: `private-schedule-${runSuffix}`, name: 'Private Schedule', category: 'Research',
      visibility: 'private', membershipPolicy: 'approval', postingPolicy: 'members',
    })
    expect(created.statusCode, created.body).toBe(201)
    const communityId = created.json().data.community.id as string
    const denied = await authed(outsider.accessToken, 'GET', `/v1/communities/${communityId}/event-conflicts?${WINDOW}`)
    expect(denied.statusCode).toBe(404)
    expect(denied.body).not.toContain('Private Schedule')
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
