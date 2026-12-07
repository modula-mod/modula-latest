import type {Selectable} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {moduleError} from '../../modules/module-errors.js'
import {FeedService} from '../feeds/service.js'
import {ProfileRepository} from '../profiles/repository.js'
import {ProfileWriteService} from '../profiles/writes.js'
import {
  MAX_STARTER_PACKS_PER_ACCOUNT,
  newStarterPackId,
  validateStarterPackFeeds,
  validateStarterPackMembers,
  validateStarterPackMeta,
  type StarterPackDto,
  type StarterPackFollowFeedResult,
  type StarterPackFollowMemberResult,
  type StarterPackFollowResult,
  type StarterPackMemberDto,
  type StarterPackSummaryDto,
} from './starter-packs.js'

type PackRow = Selectable<Database['greenfield_starter_packs']>

/**
 * Starter packs (P11) — see ./starter-packs.ts for the model.
 *
 * The service owns the pack tables (migration 155) and reuses the P3
 * feed service for feed detail/follow and the profile write service for
 * the per-member follow, so a pack apply is exactly "follow each member
 * as the user would, then follow each feed" — private accounts become
 * follow requests, blocks are skipped, and every outcome is reported
 * per member instead of failing the whole apply.
 */
export class StarterPackService {
  private readonly profileWrites: ProfileWriteService
  private readonly profileRepo: ProfileRepository

  constructor(
    private readonly db: ModulaDb,
    private readonly publicApiUrl = '',
    private readonly feeds: FeedService,
  ) {
    this.profileWrites = new ProfileWriteService(db)
    this.profileRepo = new ProfileRepository(db)
  }

  private shareUrl(packId: string): string {
    return `${this.publicApiUrl.replace(/\/$/, '')}/v1/starter-packs/${packId}`
  }

  /**
   * POST /v1/starter-packs: create a pack. The body is `{title,
   * description?, icon?, members, feeds?}`; unknown top-level fields are
   * rejected. Members are actor ids (1..150); feeds are custom-feed ids
   * (0..3) that must already exist. Per-account cap is
   * MAX_STARTER_PACKS_PER_ACCOUNT (20).
   */
  async createStarterPack(accountId: string, body: unknown, viewerActorId: string | null): Promise<StarterPackDto> {
    const raw = requireObjectBody(body)
    for (const key of Object.keys(raw)) {
      if (!['title', 'description', 'icon', 'members', 'feeds'].includes(key)) {
        throw moduleError('VALIDATION_FAILED', `Unknown field: ${key}`)
      }
    }
    const meta = validateStarterPackMeta(raw)
    if (raw.members === undefined) throw moduleError('VALIDATION_FAILED', 'members is required')
    const members = validateStarterPackMembers(raw.members)
    const feeds = validateStarterPackFeeds(raw.feeds)
    await this.assertFeedsExist(feeds)
    const counted = await this.db
      .selectFrom('greenfield_starter_packs')
      .select(eb => eb.fn.countAll<number>().as('count'))
      .where('owner_account_id', '=', accountId)
      .executeTakeFirst()
    if (Number(counted?.count ?? 0) >= MAX_STARTER_PACKS_PER_ACCOUNT) {
      throw moduleError('VALIDATION_FAILED', `Starter pack limit reached (${MAX_STARTER_PACKS_PER_ACCOUNT} per account)`)
    }
    const id = newStarterPackId()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_starter_packs')
        .values({id, owner_account_id: accountId, title: meta.title, description: meta.description, icon: meta.icon, created_at: now, updated_at: now})
        .execute()
      if (members.length > 0) {
        await trx
          .insertInto('greenfield_starter_pack_members')
          .values(members.map((memberActorId, position) => ({pack_id: id, member_actor_id: memberActorId, position})))
          .execute()
      }
      if (feeds.length > 0) {
        await trx
          .insertInto('greenfield_starter_pack_feeds')
          .values(feeds.map((feedId, position) => ({pack_id: id, feed_id: feedId, position})))
          .execute()
      }
    })
    return this.getStarterPack(id, accountId, viewerActorId)
  }

  /** GET /v1/starter-packs: my own packs, newest first (counts, no member profiles). */
  async listMyStarterPacks(accountId: string): Promise<StarterPackSummaryDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_starter_packs')
      .selectAll()
      .where('owner_account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute()
    if (rows.length === 0) return []
    const ids = rows.map(row => row.id)
    const [memberCounts, feedCounts, followerCounts, followed] = await Promise.all([
      this.countsByPack('greenfield_starter_pack_members', ids),
      this.countsByPack('greenfield_starter_pack_feeds', ids),
      this.countsByPack('greenfield_starter_pack_follows', ids),
      this.packFollowedSet(accountId, ids),
    ])
    const ownerHandle = await this.ownerHandleForAccount(accountId)
    return rows.map(row =>
      this.packRowToSummary(row, {
        memberCount: memberCounts.get(row.id) ?? 0,
        feedCount: feedCounts.get(row.id) ?? 0,
        followerCount: followerCounts.get(row.id) ?? 0,
        followed: followed.has(row.id),
        ownerHandle,
      }),
    )
  }

  /**
   * GET /v1/starter-packs/:packId: the shared-link target. Auth-optional:
   * signed-out viewers see the preview with viewer-relative flags false.
   * Members whose profile cannot be shown to this viewer (deleted, or
   * private and not followed) resolve as unavailable rather than failing
   * the pack; feeds deleted mid-flight are skipped the same way.
   */
  async getStarterPack(packId: string, accountId: string | null, viewerActorId: string | null): Promise<StarterPackDto> {
    const row = await this.loadPack(packId)
    const [memberRows, feedRows, followState] = await Promise.all([
      this.db
        .selectFrom('greenfield_starter_pack_members')
        .selectAll()
        .where('pack_id', '=', packId)
        .orderBy('position', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_starter_pack_feeds')
        .selectAll()
        .where('pack_id', '=', packId)
        .orderBy('position', 'asc')
        .execute(),
      this.getStarterPackFollowState(packId, accountId),
    ])
    const [followedActors, pendingActors] = viewerActorId
      ? await Promise.all([this.followedActorSet(viewerActorId), this.pendingActorSet(viewerActorId)])
      : [new Set<string>(), new Set<string>()]
    const members: StarterPackMemberDto[] = await Promise.all(
      memberRows.map(async memberRow => {
        const profile = await this.profileRepo.getByActorId(memberRow.member_actor_id, viewerActorId)
        return {
          actorId: memberRow.member_actor_id,
          profile,
          available: profile !== null,
          followed: followedActors.has(memberRow.member_actor_id),
          pending: pendingActors.has(memberRow.member_actor_id),
        }
      }),
    )
    const feeds = (
      await Promise.all(
        feedRows.map(feedRow =>
          this.feeds.getFeedDetail(feedRow.feed_id, accountId, viewerActorId).catch(error => {
            if ((error as {code?: string} | null)?.code === 'NOT_FOUND') return null
            throw error
          }),
        ),
      )
    ).filter((feed): feed is NonNullable<typeof feed> => feed !== null)
    const ownerHandle = await this.ownerHandleForAccount(row.owner_account_id)
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      icon: row.icon,
      ownerAccountId: row.owner_account_id,
      ownerHandle,
      members,
      feeds,
      memberCount: memberRows.length,
      feedCount: feedRows.length,
      followerCount: followState.followerCount,
      followed: followState.followed,
      shareUrl: this.shareUrl(row.id),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  /**
   * PATCH /v1/starter-packs/:packId: owner-only. Any subset of
   * title/description/icon/members/feeds; unknown fields are rejected; an
   * empty body is a validation failure. Supplying members or feeds
   * replaces the whole list (in pack order).
   */
  async updateStarterPack(
    accountId: string,
    packId: string,
    body: unknown,
    viewerActorId: string | null,
  ): Promise<StarterPackDto> {
    await this.loadOwnedPack(accountId, packId)
    const raw = requireObjectBody(body)
    for (const key of Object.keys(raw)) {
      if (!['title', 'description', 'icon', 'members', 'feeds'].includes(key)) {
        throw moduleError('VALIDATION_FAILED', `Unknown field: ${key}`)
      }
    }
    if (Object.keys(raw).length === 0) throw moduleError('VALIDATION_FAILED', 'Nothing to update')
    const patch: {title?: string; description?: string; icon?: string | null; updated_at: Date} = {updated_at: new Date()}
    if (raw.title !== undefined) {
      patch.title = validateStarterPackMeta({title: raw.title}).title
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string' || raw.description.trim().length > 280) {
        throw moduleError('VALIDATION_FAILED', 'description must be at most 280 characters')
      }
      patch.description = raw.description.trim()
    }
    if (raw.icon !== undefined) {
      if (raw.icon !== null && (typeof raw.icon !== 'string' || raw.icon.trim().length < 1 || raw.icon.length > 200)) {
        throw moduleError('VALIDATION_FAILED', 'icon must be a non-empty string of at most 200 characters')
      }
      patch.icon = raw.icon as string | null
    }
    const members = raw.members !== undefined ? validateStarterPackMembers(raw.members) : undefined
    const feeds = raw.feeds !== undefined ? validateStarterPackFeeds(raw.feeds) : undefined
    if (feeds) await this.assertFeedsExist(feeds)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_starter_packs').set(patch).where('id', '=', packId).execute()
      if (members !== undefined) {
        await trx.deleteFrom('greenfield_starter_pack_members').where('pack_id', '=', packId).execute()
        if (members.length > 0) {
          await trx
            .insertInto('greenfield_starter_pack_members')
            .values(members.map((memberActorId, position) => ({pack_id: packId, member_actor_id: memberActorId, position})))
            .execute()
        }
      }
      if (feeds !== undefined) {
        await trx.deleteFrom('greenfield_starter_pack_feeds').where('pack_id', '=', packId).execute()
        if (feeds.length > 0) {
          await trx
            .insertInto('greenfield_starter_pack_feeds')
            .values(feeds.map((feedId, position) => ({pack_id: packId, feed_id: feedId, position})))
            .execute()
        }
      }
    })
    return this.getStarterPack(packId, accountId, viewerActorId)
  }

  /**
   * DELETE /v1/starter-packs/:packId: owner-only. Members, feeds and the
   * applied-by rows cascade; follows created by applying the pack are
   * ordinary follows and are NOT undone.
   */
  async deleteStarterPack(accountId: string, packId: string): Promise<{packId: string; deleted: boolean}> {
    await this.loadOwnedPack(accountId, packId)
    await this.db.deleteFrom('greenfield_starter_packs').where('id', '=', packId).execute()
    return {packId, deleted: true}
  }

  /**
   * POST /v1/starter-packs/:packId/follow: the one-tap apply. Follows
   * every member (private accounts become follow requests; the viewer
   * themself, blocked, and missing accounts are skipped) and follows
   * every feed in the pack, then records that this account applied the
   * pack. Idempotent: a second apply reports already-following and does
   * not duplicate anything. One member failing never fails the apply —
   * each outcome is reported in `members` / `feeds`.
   */
  async followStarterPack(
    accountId: string,
    viewerActorId: string,
    packId: string,
  ): Promise<StarterPackFollowResult> {
    await this.loadPack(packId)
    const [memberRows, feedRows] = await Promise.all([
      this.db
        .selectFrom('greenfield_starter_pack_members')
        .selectAll()
        .where('pack_id', '=', packId)
        .orderBy('position', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_starter_pack_feeds')
        .selectAll()
        .where('pack_id', '=', packId)
        .orderBy('position', 'asc')
        .execute(),
    ])
    const [alreadyFollowing, pendingRequests] = await Promise.all([
      this.followedActorSet(viewerActorId),
      this.pendingActorSet(viewerActorId),
    ])
    const viewerProfile = await this.db
      .selectFrom('profiles')
      .select('handle')
      .where('actor_id', '=', viewerActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    const memberResults: StarterPackFollowMemberResult[] = []
    for (const memberRow of memberRows) {
      const actorId = memberRow.member_actor_id
      if (actorId === viewerActorId) {
        memberResults.push({actorId, handle: viewerProfile?.handle ?? null, status: 'skipped-self'})
        continue
      }
      const profile = await this.db
        .selectFrom('profiles')
        .select(['id', 'handle'])
        .where('actor_id', '=', actorId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!profile) {
        memberResults.push({actorId, handle: null, status: 'skipped-not-found'})
        continue
      }
      if (alreadyFollowing.has(actorId)) {
        memberResults.push({actorId, handle: profile.handle, status: 'already-following'})
        continue
      }
      if (pendingRequests.has(actorId)) {
        memberResults.push({actorId, handle: profile.handle, status: 'pending'})
        continue
      }
      try {
        const result = await this.profileWrites.follow(viewerActorId, profile.id)
        memberResults.push({
          actorId,
          handle: profile.handle,
          status: result.relationship === 'pending' ? 'pending' : 'followed',
        })
      } catch (error: unknown) {
        const code = (error as {code?: string} | null)?.code
        if (code === 'NOT_FOUND') {
          // Blocked in either direction (or deleted mid-flight).
          memberResults.push({actorId, handle: profile.handle, status: 'skipped-blocked'})
        } else if (code === 'VALIDATION_FAILED') {
          memberResults.push({actorId, handle: profile.handle, status: 'skipped-self'})
        } else {
          throw error
        }
      }
    }

    const feedResults: StarterPackFollowFeedResult[] = []
    for (const feedRow of feedRows) {
      const detail = await this.feeds.getFeedDetail(feedRow.feed_id, accountId, viewerActorId).catch(error => {
        if ((error as {code?: string} | null)?.code === 'NOT_FOUND') return null
        throw error
      })
      if (!detail) continue
      const state = await this.feeds.getCustomFeedFollowState(feedRow.feed_id, accountId)
      if (state.followed) {
        feedResults.push({feedId: feedRow.feed_id, title: detail.title, status: 'already-following'})
      } else {
        await this.feeds.followCustomFeed(accountId, feedRow.feed_id)
        feedResults.push({feedId: feedRow.feed_id, title: detail.title, status: 'followed'})
      }
    }

    await this.db
      .insertInto('greenfield_starter_pack_follows')
      .values({pack_id: packId, follower_account_id: accountId, followed_at: new Date()})
      .onConflict(oc => oc.columns(['pack_id', 'follower_account_id']).doNothing())
      .execute()
    const followState = await this.getStarterPackFollowState(packId, accountId)
    const summary = {
      followed: memberResults.filter(result => result.status === 'followed').length,
      pending: memberResults.filter(result => result.status === 'pending').length,
      alreadyFollowing: memberResults.filter(result => result.status === 'already-following').length,
      skipped: memberResults.filter(result => result.status.startsWith('skipped')).length,
      feedsFollowed: feedResults.filter(result => result.status === 'followed').length,
      feedsAlreadyFollowing: feedResults.filter(result => result.status === 'already-following').length,
    }
    return {packId, followed: true, followerCount: followState.followerCount, members: memberResults, feeds: feedResults, summary}
  }

  async getStarterPackFollowState(
    packId: string,
    accountId: string | null,
  ): Promise<{packId: string; followed: boolean; followerCount: number}> {
    const [counts, followed] = await Promise.all([
      this.countsByPack('greenfield_starter_pack_follows', [packId]),
      accountId ? this.packFollowedSet(accountId, [packId]) : Promise.resolve(new Set<string>()),
    ])
    return {packId, followed: followed.has(packId), followerCount: counts.get(packId) ?? 0}
  }

  private async loadPack(packId: string): Promise<PackRow> {
    const row = await this.db
      .selectFrom('greenfield_starter_packs')
      .selectAll()
      .where('id', '=', packId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Unknown starter pack: ${packId}`)
    return row
  }

  private async loadOwnedPack(accountId: string, packId: string): Promise<PackRow> {
    const row = await this.loadPack(packId)
    if (row.owner_account_id !== accountId) throw moduleError('FORBIDDEN', 'Only the pack owner can change it')
    return row
  }

  /** Every feed id must name an existing custom feed (built-ins are not in the table, so they are rejected). */
  private async assertFeedsExist(feedIds: string[]): Promise<void> {
    if (feedIds.length === 0) return
    const rows = await this.db
      .selectFrom('greenfield_custom_feeds')
      .select('id')
      .where('id', 'in', feedIds)
      .execute()
    const found = new Set(rows.map(row => row.id))
    for (const feedId of feedIds) {
      if (!found.has(feedId)) throw moduleError('NOT_FOUND', `Unknown feed: ${feedId}`)
    }
  }

  private async countsByPack(
    table: 'greenfield_starter_pack_members' | 'greenfield_starter_pack_feeds' | 'greenfield_starter_pack_follows',
    packIds: string[],
  ): Promise<Map<string, number>> {
    if (packIds.length === 0) return new Map()
    const rows = await this.db
      .selectFrom(table)
      .select(['pack_id', eb => eb.fn.countAll<number>().as('count')])
      .where('pack_id', 'in', packIds)
      .groupBy('pack_id')
      .execute()
    return new Map(rows.map(row => [row.pack_id, Number(row.count)]))
  }

  private async packFollowedSet(accountId: string, packIds: string[]): Promise<Set<string>> {
    if (packIds.length === 0) return new Set()
    const rows = await this.db
      .selectFrom('greenfield_starter_pack_follows')
      .select('pack_id')
      .where('follower_account_id', '=', accountId)
      .where('pack_id', 'in', packIds)
      .execute()
    return new Set(rows.map(row => row.pack_id))
  }

  /** Actor ids the viewer actively follows. */
  private async followedActorSet(viewerActorId: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('follows')
      .select('followed_actor_id')
      .where('follower_actor_id', '=', viewerActorId)
      .where('deleted_at', 'is', null)
      .execute()
    return new Set(rows.map(row => row.followed_actor_id))
  }

  /** Actor ids the viewer has a pending follow request to. */
  private async pendingActorSet(viewerActorId: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('follow_requests')
      .select('target_actor_id')
      .where('requester_actor_id', '=', viewerActorId)
      .where('status', '=', 'PENDING')
      .execute()
    return new Set(rows.map(row => row.target_actor_id))
  }

  /** Owner account id → `@handle` (the author shown in pack lists). */
  private async ownerHandleForAccount(accountId: string): Promise<string | null> {
    const rows = await this.db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.account_id', 'profiles.handle'])
      .where('actors.account_id', '=', accountId)
      .where('actors.deleted_at', 'is', null)
      .execute()
    const handle = rows[0]?.handle
    return handle ? `@${handle}` : null
  }

  private packRowToSummary(
    row: PackRow,
    ctx: {memberCount: number; feedCount: number; followerCount: number; followed: boolean; ownerHandle: string | null},
  ): StarterPackSummaryDto {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      icon: row.icon,
      ownerAccountId: row.owner_account_id,
      ownerHandle: ctx.ownerHandle,
      memberCount: ctx.memberCount,
      feedCount: ctx.feedCount,
      followerCount: ctx.followerCount,
      followed: ctx.followed,
      shareUrl: this.shareUrl(row.id),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }
}

/** Create/update bodies must be plain objects; arrays and scalars are a validation failure. */
function requireObjectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw moduleError('VALIDATION_FAILED', 'Starter pack body must be an object')
  }
  return body as Record<string, unknown>
}
