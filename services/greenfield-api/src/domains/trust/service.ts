import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'

/**
 * Trust slices (Matei's ideas 2026-12-12, Modula 14 + 15).
 *
 * 14 — Double opt-in introductions. Growth without a spam graph: the
 * introducer must already have a mutual follow with BOTH people, no
 * block may exist between any pair, open requests and weekly volume are
 * capped, a declined pair cools down for 90 days, and requests expire
 * in 14 days. Accepting creates nothing between the parties — no
 * follow, no conversation, no E2EE session. "Connected" only means
 * both said yes; the ordinary flows keep their own gates.
 *
 * A decline is private: individual decisions are never presented to
 * the introducer or the other party. Each party sees only their own
 * decision. Ineligibility is one generic conflict, so the endpoint is
 * not an oracle for who blocked whom, who is private, or who does not
 * follow back.
 *
 * Disclosure is the minimum informed consent needs — handle and
 * display name of the three people, plus the introducer's note — and a
 * `private` profile cannot be introduced at all in v1, because they
 * never agreed to be named to a stranger.
 *
 * 15 — Scoped trust receipts. Derived at read time from records that
 * already exist; nothing is stored, nothing is scored. There is no
 * global reputation number and no field one could be read into: each
 * receipt is one scoped fact ("identity created", "person verification
 * by application", "verified publisher with N published releases") with
 * the source record it came from, so a client can tap through to the
 * thing itself. Paid tiers are deliberately absent — paying is not
 * evidence. No messaging/E2EE activity, no follower counts, no
 * behavioural signals, no negative receipts: a suspended publisher or
 * a revoked verification simply produces no receipt, because this is
 * a list of what is currently true, not a rap sheet.
 */

const EXPIRY_DAYS = 14
const DECLINE_COOLDOWN_DAYS = 90
const MAX_OPEN = 10
const MAX_PER_WEEK = 20
const DAY_MS = 24 * 60 * 60 * 1000

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

type Person = {actorId: string; accountId: string | null; handle: string; displayName: string; visibility: string; joinedAt: Date}

type IntroductionRow = {
  id: string
  introducer_actor_id: string
  party_a_actor_id: string
  party_b_actor_id: string
  note: string | null
  state: 'pending' | 'connected' | 'closed' | 'expired' | 'cancelled'
  party_a_decision: 'pending' | 'accepted' | 'declined'
  party_b_decision: 'pending' | 'accepted' | 'declined'
  expires_at: Date
  resolved_at: Date | null
  created_at: Date
  updated_at: Date
}

export class TrustService {
  constructor(private readonly db: ModulaDb) {}

  private async personByHandle(handle: string): Promise<Person | null> {
    const row = await this.db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select([
        'profiles.actor_id as actor_id', 'actors.account_id as account_id',
        'profiles.handle as handle', 'profiles.display_name as display_name',
        'profiles.visibility as visibility', 'profiles.joined_at as joined_at',
        'actors.kind as actor_kind',
      ])
      .where(sql`lower(profiles.handle)`, '=', handle.replace(/^@/, '').trim().toLowerCase())
      .where('profiles.deleted_at', 'is', null)
      .where('actors.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row || row.actor_kind !== 'person') return null
    return {actorId: row.actor_id, accountId: row.account_id, handle: row.handle,
      displayName: row.display_name, visibility: row.visibility, joinedAt: row.joined_at}
  }

  private async peopleByActorIds(ids: string[]): Promise<Map<string, Person>> {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select([
        'profiles.actor_id as actor_id', 'actors.account_id as account_id',
        'profiles.handle as handle', 'profiles.display_name as display_name',
        'profiles.visibility as visibility', 'profiles.joined_at as joined_at',
      ])
      .where('profiles.actor_id', 'in', unique)
      .where('profiles.deleted_at', 'is', null)
      .execute()
    return new Map(rows.map(row => [row.actor_id, {
      actorId: row.actor_id, accountId: row.account_id, handle: row.handle,
      displayName: row.display_name, visibility: row.visibility, joinedAt: row.joined_at,
    }]))
  }

  private async blockedBetween(ids: string[]): Promise<boolean> {
    const row = await this.db.selectFrom('blocks').select('id')
      .where('blocker_actor_id', 'in', ids)
      .where('blocked_actor_id', 'in', ids)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return Boolean(row)
  }

  /** Lazy expiry: correctness never waits for a worker. */
  private async expireStale(now: Date, actorId?: string): Promise<void> {
    let query = this.db.updateTable('introductions')
      .set({state: 'expired', resolved_at: now, updated_at: now})
      .where('state', '=', 'pending')
      .where('expires_at', '<=', now)
    if (actorId) {
      query = query.where(eb => eb.or([
        eb('introducer_actor_id', '=', actorId),
        eb('party_a_actor_id', '=', actorId),
        eb('party_b_actor_id', '=', actorId),
      ]))
    }
    await query.execute()
  }

  // Introductions require an adult date of birth on all three accounts. A missing
  // date or an uninitialised teen-safety row must not provide a way around this.
  private async adults(ids: string[]) {
    const rows = await this.db.selectFrom('actors as a')
      .innerJoin('greenfield_accounts as g', 'g.account_id', 'a.account_id')
      .select('a.id').where('a.id', 'in', ids).where('a.deleted_at', 'is', null)
      .where('a.kind', '=', 'person')
      .where(sql<boolean>`g.date_of_birth <= CURRENT_DATE - INTERVAL '18 years'`).execute()
    return rows.length === 3
  }

  async createIntroduction(introducerActorId: string, input: {firstHandle?: unknown; secondHandle?: unknown; note?: unknown}) {
    const now = new Date()
    const first = String(input.firstHandle ?? '').trim()
    const second = String(input.secondHandle ?? '').trim()
    if (!first || !second) fail('VALIDATION_FAILED', 'firstHandle and secondHandle are required')
    let note: string | null = null
    if (input.note != null) {
      note = String(input.note).trim() || null
      if (note && note.length > 280) fail('VALIDATION_FAILED', 'note exceeds 280 characters')
    }
    // One generic refusal for every ineligibility, so this is not an
    // oracle for blocks, private profiles or one-way follows.
    const ineligible = () => fail('CONFLICT', 'That introduction cannot be made')
    const [a, b] = await Promise.all([this.personByHandle(first), this.personByHandle(second)])
    if (!a || !b) ineligible()
    if (a!.actorId === b!.actorId) fail('VALIDATION_FAILED', 'An introduction needs two different people')
    if (a!.actorId === introducerActorId || b!.actorId === introducerActorId) {
      fail('VALIDATION_FAILED', 'You cannot introduce yourself')
    }
    if (a!.visibility === 'private' || b!.visibility === 'private') ineligible()
    const ids = [introducerActorId, a!.actorId, b!.actorId]
    if (!(await this.adults(ids)) || await this.blockedBetween(ids)) ineligible()

    // The introducer must already know both people, in both directions.
    const edges = await this.db.selectFrom('follows')
      .select(['follower_actor_id', 'followed_actor_id'])
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([
        eb.and([eb('follower_actor_id', '=', introducerActorId), eb('followed_actor_id', 'in', [a!.actorId, b!.actorId])]),
        eb.and([eb('followed_actor_id', '=', introducerActorId), eb('follower_actor_id', 'in', [a!.actorId, b!.actorId])]),
      ]))
      .execute()
    if (new Set(edges.map(e => `${e.follower_actor_id}>${e.followed_actor_id}`)).size < 4) ineligible()

    return this.db.transaction().execute(async trx => {
      for (const id of [...ids].sort()) {
        await sql`SELECT pg_advisory_xact_lock(hashtext('introductions'), hashtext(${id}))`.execute(trx)
      }
      const service = new TrustService(trx)
      await service.expireStale(now, introducerActorId)
      const [partyA, partyB] = [a!.actorId, b!.actorId].sort()
      for (const recipient of [partyA!, partyB!]) {
        const incoming = await trx.selectFrom('introductions').select('id')
          .where(eb => eb.or([eb('party_a_actor_id', '=', recipient), eb('party_b_actor_id', '=', recipient)]))
          .where('created_at', '>', new Date(now.getTime() - 7 * DAY_MS)).limit(MAX_OPEN).execute()
        if (incoming.length >= MAX_OPEN) ineligible()
      }
      const recent = await trx.selectFrom('introductions').select(['id', 'state', 'created_at', 'resolved_at'])
        .where('introducer_actor_id', '=', introducerActorId)
        .execute()
      if (recent.filter(r => r.state === 'pending').length >= MAX_OPEN) {
        fail('RATE_LIMITED', 'Too many introductions are already open')
      }
      if (recent.filter(r => r.created_at.getTime() > now.getTime() - 7 * DAY_MS).length >= MAX_PER_WEEK) {
        fail('RATE_LIMITED', 'Too many introductions this week')
      }
      const pairRows = await trx.selectFrom('introductions').select(['state', 'resolved_at'])
        .where('introducer_actor_id', '=', introducerActorId)
        .where('party_a_actor_id', '=', partyA!)
        .where('party_b_actor_id', '=', partyB!)
        .execute()
      if (pairRows.some(r => r.state === 'pending')) fail('CONFLICT', 'That introduction is already open')
      // A decline (or a connection) is not re-asked by the same person.
      if (pairRows.some(r => r.state !== 'pending' &&
        (r.resolved_at?.getTime() ?? 0) > now.getTime() - DECLINE_COOLDOWN_DAYS * DAY_MS)) ineligible()

      const id = uuidv7()
      try {
        await trx.insertInto('introductions').values({
          id, introducer_actor_id: introducerActorId,
          party_a_actor_id: partyA!, party_b_actor_id: partyB!, note,
          state: 'pending', party_a_decision: 'pending', party_b_decision: 'pending',
          expires_at: new Date(now.getTime() + EXPIRY_DAYS * DAY_MS),
          resolved_at: null, created_at: now, updated_at: now,
        }).execute()
      } catch (error) {
        // The partial unique index is the race backstop.
        if ((error as {code?: string})?.code === '23505') fail('CONFLICT', 'That introduction is already open')
        throw error
      }
      return service.present((await service.rowById(id))!, introducerActorId)
    })
  }

  private async rowById(id: string): Promise<IntroductionRow | undefined> {
    return this.db.selectFrom('introductions').selectAll().where('id', '=', id).executeTakeFirst() as Promise<IntroductionRow | undefined>
  }

  async listIntroductions(actorId: string) {
    await this.expireStale(new Date(), actorId)
    const rows = await this.db.selectFrom('introductions').selectAll()
      .where(eb => eb.or([
        eb('introducer_actor_id', '=', actorId),
        eb('party_a_actor_id', '=', actorId),
        eb('party_b_actor_id', '=', actorId),
      ]))
      .orderBy('created_at', 'desc').limit(100).execute() as IntroductionRow[]
    const people = await this.peopleByActorIds(rows.flatMap(r => [r.introducer_actor_id, r.party_a_actor_id, r.party_b_actor_id]))
    return Promise.all(rows.map(row => this.present(row, actorId, people)))
  }

  async decide(actorId: string, id: string, decision: 'accepted' | 'declined') {
    const now = new Date()
    await this.expireStale(now, actorId)
    const row = await this.rowById(id)
    // Not a party (including the introducer) reads as not found.
    if (!row || (row.party_a_actor_id !== actorId && row.party_b_actor_id !== actorId)) {
      fail('NOT_FOUND', 'Introduction not found')
    }
    if (row!.state !== 'pending') fail('CONFLICT', 'That introduction is no longer open')
    const isA = row!.party_a_actor_id === actorId
    const own = isA ? row!.party_a_decision : row!.party_b_decision
    if (own !== 'pending') fail('CONFLICT', 'You have already answered that introduction')
    // A block placed since the request ends it quietly, either way.
    const ids = [row!.introducer_actor_id, row!.party_a_actor_id, row!.party_b_actor_id]
    const blocked = !(await this.adults(ids)) || await this.blockedBetween(ids)
    const effective = blocked ? 'declined' : decision
    const other = isA ? row!.party_b_decision : row!.party_a_decision
    const state = effective === 'declined' ? 'closed' : other === 'accepted' ? 'connected' : 'pending'
    const updated = await this.db.updateTable('introductions')
      .set({
        ...(isA ? {party_a_decision: effective} : {party_b_decision: effective}),
        state, resolved_at: state === 'pending' ? null : now, updated_at: now,
      })
      .where('id', '=', id).where('state', '=', 'pending')
      .where(isA ? 'party_a_decision' : 'party_b_decision', '=', 'pending')
      .returningAll().executeTakeFirst() as IntroductionRow | undefined
    if (!updated) fail('CONFLICT', 'That introduction is no longer open')
    // Two accepts racing can each read the other as pending and leave a
    // pending row both have accepted; the second writer settles it.
    if (updated!.state === 'pending' && updated!.party_a_decision === 'accepted' && updated!.party_b_decision === 'accepted') {
      const settled = await this.db.updateTable('introductions')
        .set({state: 'connected', resolved_at: now, updated_at: now})
        .where('id', '=', id).where('state', '=', 'pending')
        .returningAll().executeTakeFirst() as IntroductionRow | undefined
      return this.present(settled ?? (await this.rowById(id))!, actorId)
    }
    return this.present(updated!, actorId)
  }

  async cancel(actorId: string, id: string) {
    const now = new Date()
    await this.expireStale(now, actorId)
    const row = await this.rowById(id)
    if (!row || row.introducer_actor_id !== actorId) fail('NOT_FOUND', 'Introduction not found')
    if (row!.state !== 'pending') fail('CONFLICT', 'That introduction is no longer open')
    const updated = await this.db.updateTable('introductions')
      .set({state: 'cancelled', resolved_at: now, updated_at: now})
      .where('id', '=', id).where('state', '=', 'pending')
      .returningAll().executeTakeFirst() as IntroductionRow | undefined
    if (!updated) fail('CONFLICT', 'That introduction is no longer open')
    return this.present(updated!, actorId)
  }

  private async present(row: IntroductionRow, viewerActorId: string, known?: Map<string, Person>) {
    const people = known ?? await this.peopleByActorIds([row.introducer_actor_id, row.party_a_actor_id, row.party_b_actor_id])
    const brief = (actorId: string) => {
      const person = people.get(actorId)
      return person ? {actorId, handle: person.handle, displayName: person.displayName} : {actorId, handle: null, displayName: null}
    }
    const role = viewerActorId === row.introducer_actor_id ? 'introducer' : 'party'
    return {
      id: row.id, role, state: row.state, note: row.note,
      introducer: brief(row.introducer_actor_id),
      parties: [brief(row.party_a_actor_id), brief(row.party_b_actor_id)],
      // Only ever your own answer. Who else answered, or how, is not
      // in this shape at all.
      yourDecision: role === 'party'
        ? (viewerActorId === row.party_a_actor_id ? row.party_a_decision : row.party_b_decision)
        : null,
      expiresAt: row.expires_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      resolvedAt: row.resolved_at?.toISOString() ?? null,
    }
  }

  async trustReceipts(viewerActorId: string, handle: string) {
    const person = await this.personByHandle(handle)
    if (!person) fail('NOT_FOUND', 'Profile not found')
    if (person!.actorId !== viewerActorId) {
      if (await this.blockedBetween([viewerActorId, person!.actorId])) fail('NOT_FOUND', 'Profile not found')
      if (person!.visibility !== 'public') {
        const follows = (person!.visibility === 'followers' || person!.visibility === 'teams')
          ? await this.db.selectFrom('follows').select('id')
              .where('follower_actor_id', '=', viewerActorId)
              .where('followed_actor_id', '=', person!.actorId)
              .where('deleted_at', 'is', null).executeTakeFirst()
          : undefined
        if (!follows) fail('NOT_FOUND', 'Profile not found')
      }
    }
    const asOf = new Date().toISOString()
    const receipts: Array<Record<string, unknown>> = [{
      id: `identity:${person!.handle}`, scope: 'identity', kind: 'identity_created',
      facts: {joinedOn: person!.joinedAt.toISOString().slice(0, 10)},
      source: {kind: 'profile', id: person!.handle, route: `/v1/profiles/${person!.handle}`},
      asOf,
    }]

    if (person!.accountId) {
      const verification = await this.db.selectFrom('greenfield_verification_statuses')
        .select(['state', 'verification_type', 'effective_at', 'reverification_due_at', 'verified_via'])
        .where('account_id', '=', person!.accountId).executeTakeFirst()
      if (verification?.state === 'verified' && verification.effective_at && verification.effective_at <= new Date(asOf)
        && (!verification.reverification_due_at || verification.reverification_due_at > new Date(asOf))) {
        receipts.push({
          id: `verification:${person!.handle}`, scope: 'verification', kind: 'verified',
          facts: {
            verificationType: verification.verification_type,
            verifiedVia: verification.verified_via,
            effectiveAt: verification.effective_at.toISOString(),
            reverificationDueAt: verification.reverification_due_at?.toISOString() ?? null,
          },
          source: {kind: 'verification_status', id: person!.handle, route: `/v1/profiles/${person!.handle}`},
          asOf,
        })
      }
    }

    const owners = await this.db.selectFrom('greenfield_publisher_owners')
      .select('publisher_id')
      .where(eb => person!.accountId
        ? eb.or([eb('account_id', '=', person!.accountId), eb('actor_id', '=', person!.actorId)])
        : eb('actor_id', '=', person!.actorId))
      .execute()
    const publisherIds = [...new Set(owners.map(o => o.publisher_id))]
    if (publisherIds.length > 0) {
      const publishers = await this.db.selectFrom('greenfield_publishers')
        .select(['publisher_id', 'display_name', 'status', 'verified_at'])
        .where('publisher_id', 'in', publisherIds)
        .where('status', '=', 'verified')
        .execute()
      for (const publisher of publishers) {
        const releases = await this.db.selectFrom('greenfield_module_releases')
          .select(({fn}) => [fn.count<number>('release_id').as('count'), fn.max<Date | null>('published_at').as('latest')])
          .where('publisher_id', '=', publisher.publisher_id)
          .where('release_state', '=', 'published')
          .where('published_at', 'is not', null)
          .executeTakeFirst()
        receipts.push({
          id: `publisher:${publisher.publisher_id}`, scope: 'publishing', kind: 'verified_publisher',
          facts: {
            displayName: publisher.display_name,
            verifiedAt: publisher.verified_at?.toISOString() ?? null,
            publishedReleases: Number(releases?.count ?? 0),
            latestPublishedAt: releases?.latest ? new Date(releases.latest).toISOString() : null,
          },
          source: {kind: 'publisher', id: publisher.publisher_id, route: null},
          asOf,
        })
      }
    }

    // No score, no rank, no total: scoped facts only, each tappable to
    // the record it was derived from.
    return {handle: person!.handle, receipts, globalScore: null}
  }
}
