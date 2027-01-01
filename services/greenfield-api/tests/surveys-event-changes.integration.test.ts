import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {CommunityEventChangesService} from '../src/domains/communities/event-changes.js'
import {CreatorSurveyService} from '../src/domains/monetisation/surveys.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('finds 602/603 surveys and event changes', () => {
  let db: ModulaDb
  const suffix = randomUUID().slice(0, 8)
  const now = new Date()

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
  })
  afterAll(async () => { await db.destroy() })

  async function account(name: string) {
    const accountId = `${name}-${suffix}`
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: accountId, status: 'active',
      date_of_birth: null, created_at: now, updated_at: now,
    } as any).execute()
    const actorId = randomUUID()
    await db.insertInto('actors').values({
      id: actorId, account_id: accountId, kind: 'person',
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    return {accountId, actorId}
  }

  it('refuses surveys without a real active or cancelled subscription', async () => {
    const fan = await account('fan')
    const creator = await account('creator')
    const surveys = new CreatorSurveyService(db)
    await expect(surveys.submit(fan.accountId, 'missing', {kind: 'join', reasonCode: 'content'}))
      .rejects.toMatchObject({code: 'NOT_FOUND'})
    const subscriptionId = `sub-${suffix}`
    await db.insertInto('greenfield_creator_subscriptions').values({
      subscription_id: subscriptionId, fan_account_id: fan.accountId,
      creator_account_id: creator.accountId, tier_id: 'fan', status: 'pending_payment',
      provider: 'stripe', provider_reference: null, provider_customer_reference: null,
      provider_price_reference: null, current_period_start: null, current_period_end: null,
      cancel_at_period_end: false, created_at: now, updated_at: now,
    }).execute()
    await expect(surveys.submit(fan.accountId, subscriptionId, {kind: 'join', reasonCode: 'content'}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    await db.updateTable('greenfield_creator_subscriptions').set({status: 'active'})
      .where('subscription_id', '=', subscriptionId).execute()
    await expect(surveys.submit(fan.accountId, subscriptionId, {kind: 'leave', reasonCode: 'price'}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    expect(await surveys.submit(fan.accountId, subscriptionId, {kind: 'join', reasonCode: 'content'}))
      .toMatchObject({kind: 'join'})
    await expect(surveys.submit(fan.accountId, subscriptionId, {kind: 'join', reasonCode: 'content'}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    const summary = await surveys.creatorSummary(creator.accountId)
    expect(summary.groups).toEqual([]) // one answer is a suppressed small group
    expect(summary.coverage.join).toMatchObject({responses: 1, eligible: 1})
  })

  it('moves a place atomically and never overfills the target under concurrency', async () => {
    const owner = await account('owner')
    const one = await account('one')
    const two = await account('two')
    const communityId = randomUUID()
    await db.insertInto('greenfield_communities').values({
      community_id: communityId, slug: `changes-${suffix}`, owner_actor_id: owner.actorId,
      name: 'Changes', description: '', category: 'Technology', visibility: 'public',
      discoverable: true, featured: false, membership_policy: 'open', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null, created_at: now, updated_at: now,
      deleted_at: null, version: 1,
    }).execute()
    for (const [person, role] of [[owner, 'owner'], [one, 'member'], [two, 'member']] as const) {
      await db.insertInto('greenfield_community_memberships').values({
        community_id: communityId, actor_id: person.actorId, role, status: 'active',
        notify_mentions: true, weekly_digest: false, event_reminders: true,
        joined_at: now, created_at: now, updated_at: now, version: 1,
      }).execute()
    }
    const event = async (title: string, capacity: number | null, days: number) => {
      const eventId = randomUUID()
      const starts = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
      await db.insertInto('greenfield_community_events').values({
        event_id: eventId, community_id: communityId, creator_actor_id: owner.actorId,
        title, description: '', starts_at: starts,
        ends_at: new Date(starts.getTime() + 60 * 60 * 1000), timezone: 'Europe/London',
        location_type: 'tba', location_name: null, online_url: null, cover_attachment_id: null,
        capacity, status: 'scheduled', created_at: now, updated_at: now, deleted_at: null, version: 1,
      }).execute()
      return eventId
    }
    const sourceA = await event('A', null, 7)
    const sourceB = await event('B', null, 8)
    const target = await event('Target', 1, 9)
    const changes = new CommunityEventChangesService(db)
    for (const [eventId, person] of [[sourceA, one], [sourceB, two]] as const) {
      await db.insertInto('greenfield_community_event_responses').values({
        event_id: eventId, actor_id: person.actorId, response: 'going', created_at: now, updated_at: now,
      }).execute()
      // Off by default until the organiser opts in.
      await expect(changes.transfer(person.actorId, communityId, eventId, {toEventId: target}))
        .rejects.toMatchObject({code: 'CONFLICT'})
      await changes.setPolicy(owner.actorId, communityId, eventId, {selfServiceEnabled: true, closesHoursBefore: 24})
    }
    const results = await Promise.allSettled([
      changes.transfer(one.actorId, communityId, sourceA, {toEventId: target}),
      changes.transfer(two.actorId, communityId, sourceB, {toEventId: target}),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const going = await db.selectFrom('greenfield_community_event_responses').selectAll()
      .where('event_id', '=', target).where('response', '=', 'going').execute()
    expect(going).toHaveLength(1)
    // The loser kept their original place.
    const loser = going[0]!.actor_id === one.actorId ? {person: two, eventId: sourceB} : {person: one, eventId: sourceA}
    expect(await db.selectFrom('greenfield_community_event_responses').selectAll()
      .where('event_id', '=', loser.eventId).where('actor_id', '=', loser.person.actorId)
      .executeTakeFirst()).toMatchObject({response: 'going'})
  })
})
