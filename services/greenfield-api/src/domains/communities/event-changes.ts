import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {domainError} from '../attachments/policy.js'

/**
 * Find 603 — organiser-approved self-service event changes, free first.
 *
 * Community events (086) are free RSVPs with optional capacity: no price,
 * ticket, check-in or refund exists, so none is invented. The genuine gap
 * is atomicity — today moving means cancelling one response and hoping
 * the other event still has room. Here an organiser opts an event in
 * (off by default, optional closing window), and a member who is going
 * can move to another scheduled, not-yet-started event in the same
 * community in one transaction: if the target is full, the original
 * place is untouched.
 *
 * Concurrency: the transfer takes the SAME per-event advisory locks the
 * ordinary RSVP path uses (`community-event-response:<eventId>`, see
 * CommunityService.respondToEvent) for both events, in sorted event-id
 * order, before any row lock, and rechecks capacity inside the
 * transaction. A transfer therefore serialises against direct RSVPs to
 * either event and against opposite-direction transfers, rather than
 * racing them on row locks alone.
 */

export function validateChangePolicy(input: Record<string, unknown>) {
  if (typeof input.selfServiceEnabled !== 'boolean') {
    throw domainError('selfServiceEnabled must be a boolean', 'VALIDATION_FAILED')
  }
  const closes = input.closesHoursBefore ?? 0
  if (typeof closes !== 'number' || !Number.isInteger(closes) || closes < 0 || closes > 720) {
    throw domainError('closesHoursBefore must be an integer from 0 to 720', 'VALIDATION_FAILED')
  }
  return {selfServiceEnabled: input.selfServiceEnabled, closesHoursBefore: closes}
}

export function changeWindowOpen(
  policy: {self_service_enabled: boolean; closes_hours_before: number} | null | undefined,
  startsAt: Date,
  now: Date,
): boolean {
  if (!policy?.self_service_enabled) return false
  return now.getTime() < startsAt.getTime() - policy.closes_hours_before * 60 * 60 * 1000
}

async function advisoryLock(trx: Transaction<Database>, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
}

export class CommunityEventChangesService {
  constructor(private readonly db: ModulaDb) {}

  /** Same visibility and membership rules as CommunityService. */
  private async access(communityId: string, eventId: string, actorId: string) {
    const community = await this.db.selectFrom('greenfield_communities').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!community) throw domainError('Community not found', 'NOT_FOUND')
    const membership = await this.db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', actorId).executeTakeFirst()
    if (community.visibility === 'private' && membership?.status !== 'active') {
      throw domainError('Community not found', 'NOT_FOUND')
    }
    if (!membership || membership.status !== 'active' || membership.role === 'restricted') {
      throw domainError('Active community membership is required', 'FORBIDDEN')
    }
    const event = await this.db.selectFrom('greenfield_community_events').selectAll()
      .where('community_id', '=', communityId).where('event_id', '=', eventId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!event) throw domainError('Community event not found', 'NOT_FOUND')
    const host = event.creator_actor_id === actorId
      || ['owner', 'admin', 'moderator'].includes(membership.role)
    return {event, membership, host}
  }

  private async policy(eventId: string) {
    return this.db.selectFrom('greenfield_community_event_change_policies').selectAll()
      .where('event_id', '=', eventId).executeTakeFirst()
  }

  async getPolicy(actorId: string, communityId: string, eventId: string) {
    const {event} = await this.access(communityId, eventId, actorId)
    const policy = await this.policy(eventId)
    return {
      selfServiceEnabled: policy?.self_service_enabled ?? false,
      closesHoursBefore: policy?.closes_hours_before ?? 0,
      windowOpen: changeWindowOpen(policy, event.starts_at, new Date()),
      priceDifference: null,
      note: 'Community events are free, so there is no price difference, refund or credit.',
    }
  }

  async setPolicy(actorId: string, communityId: string, eventId: string, input: Record<string, unknown>) {
    const {host} = await this.access(communityId, eventId, actorId)
    if (!host) throw domainError('Only an event host can set the change policy', 'FORBIDDEN')
    const values = validateChangePolicy(input)
    await this.db.insertInto('greenfield_community_event_change_policies').values({
      event_id: eventId, self_service_enabled: values.selfServiceEnabled,
      closes_hours_before: values.closesHoursBefore, updated_by_actor_id: actorId, updated_at: new Date(),
    }).onConflict(conflict => conflict.column('event_id').doUpdateSet({
      self_service_enabled: values.selfServiceEnabled, closes_hours_before: values.closesHoursBefore,
      updated_by_actor_id: actorId, updated_at: new Date(),
    })).execute()
    return this.getPolicy(actorId, communityId, eventId)
  }

  /** Eligible targets with remaining capacity shown before any move. */
  async options(actorId: string, communityId: string, eventId: string) {
    const {event} = await this.access(communityId, eventId, actorId)
    const now = new Date()
    const policy = await this.policy(eventId)
    if (!changeWindowOpen(policy, event.starts_at, now) || event.status !== 'scheduled') {
      return {windowOpen: false, options: []}
    }
    const candidates = await this.db.selectFrom('greenfield_community_events').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null)
      .where('status', '=', 'scheduled').where('starts_at', '>', now)
      .where('event_id', '<>', eventId).orderBy('starts_at').limit(50).execute()
    const options = []
    for (const candidate of candidates) {
      const count = await this.db.selectFrom('greenfield_community_event_responses')
        .select(sql<number>`count(*)::int`.as('count')).where('event_id', '=', candidate.event_id)
        .where('response', '=', 'going').executeTakeFirstOrThrow()
      const mine = await this.db.selectFrom('greenfield_community_event_responses').select(['response'])
        .where('event_id', '=', candidate.event_id).where('actor_id', '=', actorId).executeTakeFirst()
      options.push({
        eventId: candidate.event_id, title: candidate.title,
        startsAt: candidate.starts_at.toISOString(), capacity: candidate.capacity,
        going: count.count,
        placesLeft: candidate.capacity === null ? null : Math.max(0, candidate.capacity - count.count),
        alreadyGoing: mine?.response === 'going',
      })
    }
    return {windowOpen: true, options}
  }

  async transfer(actorId: string, communityId: string, eventId: string, input: Record<string, unknown>) {
    await this.access(communityId, eventId, actorId)
    const toEventId = typeof input.toEventId === 'string' ? input.toEventId : ''
    if (!toEventId || toEventId === eventId) {
      throw domainError('toEventId must name a different event', 'VALIDATION_FAILED')
    }
    const transferId = randomUUID()
    await this.db.transaction().execute(async trx => {
      // Same locks as respondToEvent, both events, sorted, before row locks.
      for (const id of [eventId, toEventId].sort()) {
        await advisoryLock(trx, `community-event-response:${id}`)
      }
      const load = (id: string) => trx.selectFrom('greenfield_community_events').selectAll()
        .where('event_id', '=', id).where('community_id', '=', communityId)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      const [first, second] = [eventId, toEventId].sort()
      const rows = new Map<string, Awaited<ReturnType<typeof load>>>()
      rows.set(first!, await load(first!))
      rows.set(second!, await load(second!))
      const from = rows.get(eventId)
      const to = rows.get(toEventId)
      if (!from || !to) throw domainError('Community event not found', 'NOT_FOUND')
      const now = new Date()
      const policy = await trx.selectFrom('greenfield_community_event_change_policies').selectAll()
        .where('event_id', '=', eventId).executeTakeFirst()
      if (from.status !== 'scheduled' || !changeWindowOpen(policy, from.starts_at, now)) {
        throw domainError('Self-service changes are not open for this event', 'CONFLICT')
      }
      if (to.status !== 'scheduled' || to.starts_at.getTime() <= now.getTime()) {
        throw domainError('That event has started or been cancelled', 'CONFLICT')
      }
      const mine = await trx.selectFrom('greenfield_community_event_responses').selectAll()
        .where('event_id', '=', eventId).where('actor_id', '=', actorId).executeTakeFirst()
      if (mine?.response !== 'going') throw domainError('Only someone going can move their place', 'CONFLICT')
      const targetMine = await trx.selectFrom('greenfield_community_event_responses').selectAll()
        .where('event_id', '=', toEventId).where('actor_id', '=', actorId).executeTakeFirst()
      if (targetMine?.response === 'going') throw domainError('You are already going to that event', 'CONFLICT')
      if (to.capacity !== null) {
        const count = await trx.selectFrom('greenfield_community_event_responses')
          .select(sql<number>`count(*)::int`.as('count')).where('event_id', '=', toEventId)
          .where('response', '=', 'going').executeTakeFirstOrThrow()
        // Throwing here rolls back: the original place was never released.
        if (count.count >= to.capacity) throw domainError('That event is full; your original place is unchanged', 'CONFLICT')
      }
      await trx.deleteFrom('greenfield_community_event_responses')
        .where('event_id', '=', eventId).where('actor_id', '=', actorId).execute()
      await trx.insertInto('greenfield_community_event_responses').values({
        event_id: toEventId, actor_id: actorId, response: 'going',
        created_at: targetMine?.created_at ?? now, updated_at: now,
      }).onConflict(conflict => conflict.columns(['event_id', 'actor_id'])
        .doUpdateSet({response: 'going', updated_at: now})).execute()
      await trx.insertInto('greenfield_community_event_transfers').values({
        transfer_id: transferId, community_id: communityId, from_event_id: eventId,
        to_event_id: toEventId, actor_id: actorId, created_at: now,
      }).execute()
    })
    return {transferId, fromEventId: eventId, toEventId, response: 'going' as const}
  }
}
