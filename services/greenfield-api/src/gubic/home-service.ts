import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'
import {GreenfieldGubicService} from '../modules/gubic-service.js'

/**
 * Gubic home (find 29): Continue Playing and opt-in friend activity,
 * built only from state that already exists — library items, play
 * sessions and achievement unlocks (082), the follow graph, blocks,
 * and the Focus presence row (169). The one new table is the person's
 * sharing choice (183); no row means private.
 *
 * Deliberately absent, because no real contract backs them yet:
 * in-game events, asynchronous challenges, leaderboards and scores
 * (bridge scores are client-reported with no anti-cheat), cloud saves
 * (storage.namespaced is declared in the manifest vocabulary but no
 * host implements it), rewards, and live "playing now" presence.
 * Rows with no real data are simply empty arrays; the client hides
 * them rather than dressing an empty catalogue up as personalised.
 */

const CONTINUE_LIMIT = 10
const ACTIVITY_LIMIT = 20
/** Friend activity older than this is history, not home-screen news. */
const ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
/** Mirrors the stale-session window in play-service.ts. */
const SESSION_STALE_MS = 10 * 60 * 1000

export type GubicActivitySharing = {shareRecentlyPlayed: boolean; shareAchievements: boolean}

const PRIVATE: GubicActivitySharing = {shareRecentlyPlayed: false, shareAchievements: false}

export class GubicHomeService {
  readonly catalogue: GreenfieldGubicService

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.catalogue = new GreenfieldGubicService(db, config)
  }

  async home(accountId: string, now = new Date()) {
    const published = new Map((await this.catalogue.listGames({limit: 100})).items.map(game => [game.gameId, game]))
    const [continuePlaying, friendActivity, activitySharing] = await Promise.all([
      this.continuePlaying(accountId, published, now),
      this.friendActivity(accountId, published, now),
      this.sharing(accountId),
    ])
    return {schemaVersion: 1, continuePlaying, friendActivity, activitySharing}
  }

  async sharing(accountId: string): Promise<GubicActivitySharing> {
    const row = await this.db.selectFrom('greenfield_gubic_activity_sharing').selectAll()
      .where('account_id', '=', accountId).executeTakeFirst()
    return row
      ? {shareRecentlyPlayed: row.share_recently_played, shareAchievements: row.share_achievements}
      : {...PRIVATE}
  }

  async updateSharing(accountId: string, input: {shareRecentlyPlayed?: unknown; shareAchievements?: unknown}) {
    for (const key of ['shareRecentlyPlayed', 'shareAchievements'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') {
        throw moduleError('VALIDATION_FAILED', `${key} must be boolean`)
      }
    }
    if (input.shareRecentlyPlayed === undefined && input.shareAchievements === undefined) {
      throw moduleError('VALIDATION_FAILED', 'shareRecentlyPlayed or shareAchievements is required')
    }
    const current = await this.sharing(accountId)
    const next: GubicActivitySharing = {
      shareRecentlyPlayed: (input.shareRecentlyPlayed as boolean | undefined) ?? current.shareRecentlyPlayed,
      shareAchievements: (input.shareAchievements as boolean | undefined) ?? current.shareAchievements,
    }
    await this.db.insertInto('greenfield_gubic_activity_sharing').values({
      account_id: accountId,
      share_recently_played: next.shareRecentlyPlayed,
      share_achievements: next.shareAchievements,
      updated_at: new Date(),
    }).onConflict(oc => oc.column('account_id').doUpdateSet({
      share_recently_played: next.shareRecentlyPlayed,
      share_achievements: next.shareAchievements,
      updated_at: new Date(),
    })).execute()
    return next
  }

  /**
   * Games this identity actually played, most recent first. Only games
   * still published: Continue Playing must be resumable truth, while a
   * delisted game keeps its history in the Library. Hidden items stay
   * hidden. No save state is claimed — the client reopens the game.
   */
  private async continuePlaying(accountId: string, published: Map<string, unknown>, now: Date) {
    const rows = await this.db.selectFrom('greenfield_gubic_library_items').selectAll()
      .where('account_id', '=', accountId).where('hidden', '=', false)
      .where('last_played_at', 'is not', null)
      .orderBy(sql`last_played_at DESC`).orderBy('game_id').execute()
    const resumable = rows.filter(row => published.has(row.game_id)).slice(0, CONTINUE_LIMIT)
    if (!resumable.length) return []
    const sessions = await this.db.selectFrom('greenfield_gubic_play_sessions')
      .select(['game_id', 'last_heartbeat_at'])
      .where('account_id', '=', accountId).where('status', '=', 'active')
      .where('game_id', 'in', resumable.map(row => row.game_id)).execute()
    // An active row with a stale heartbeat is an abandoned process,
    // not a game in progress.
    const live = new Set(sessions
      .filter(session => now.getTime() - session.last_heartbeat_at.getTime() <= SESSION_STALE_MS)
      .map(session => session.game_id))
    return resumable.map(row => ({
      gameId: row.game_id,
      lastPlayedAt: row.last_played_at!.toISOString(),
      playCount: row.play_count,
      totalPlaySeconds: Number(row.total_play_seconds),
      sessionActive: live.has(row.game_id),
      game: published.get(row.game_id),
    }))
  }

  /**
   * Recent play and achievement unlocks from friends who opted in.
   * A friend here is a mutual follow — the only symmetric relationship
   * Modula has — minus blocks in either direction, minus anyone whose
   * Focus is Invisible (activity would leak exactly what Invisible
   * hides). Each kind is shared only under its own flag, only for
   * games still published, and never for a hidden library item.
   */
  private async friendActivity(accountId: string, published: Map<string, unknown>, now: Date) {
    const friends = await this.friends(accountId)
    if (!friends.length) return []
    const sharingRows = await this.db.selectFrom('greenfield_gubic_activity_sharing').selectAll()
      .where('account_id', 'in', friends.map(friend => friend.accountId)).execute()
    const sharing = new Map(sharingRows.map(row => [row.account_id, row]))
    const byAccount = new Map(friends.map(friend => [friend.accountId, friend]))
    const recentAccounts = friends.filter(f => sharing.get(f.accountId)?.share_recently_played).map(f => f.accountId)
    const achievementAccounts = friends.filter(f => sharing.get(f.accountId)?.share_achievements).map(f => f.accountId)
    const since = new Date(now.getTime() - ACTIVITY_WINDOW_MS)

    const [played, unlocks] = await Promise.all([
      recentAccounts.length
        ? this.db.selectFrom('greenfield_gubic_library_items').selectAll()
          .where('account_id', 'in', recentAccounts).where('hidden', '=', false)
          .where('last_played_at', '>=', since).execute()
        : [],
      achievementAccounts.length
        // Inner join on a visible library item, deliberately: a game
        // hidden after the unlock, or removed from the library
        // altogether, shares no achievement either. Fail closed —
        // removal is at least as strong a signal as hiding.
        ? this.db.selectFrom('greenfield_gubic_achievement_unlocks as unlock')
          .innerJoin('greenfield_gubic_achievements as achievement', join => join
            .onRef('achievement.game_id', '=', 'unlock.game_id').onRef('achievement.achievement_key', '=', 'unlock.achievement_key'))
          .innerJoin('greenfield_gubic_library_items as library', join => join
            .onRef('library.account_id', '=', 'unlock.account_id').onRef('library.game_id', '=', 'unlock.game_id'))
          .select(['unlock.account_id', 'unlock.game_id', 'unlock.achievement_key', 'unlock.unlocked_at', 'achievement.title'])
          .where('unlock.account_id', 'in', achievementAccounts)
          .where('library.hidden', '=', false)
          // Hidden achievements are spoilers the viewer never opted
          // into: the earner sharing achievements does not reveal a
          // hidden key or title to a viewer who has not unlocked that
          // same achievement. Checked server-side against the
          // viewer's own unlocks; fail closed by dropping the item.
          .where(({eb, or}) => or([
            eb('achievement.hidden', '=', false),
            eb.exists(
              eb.selectFrom('greenfield_gubic_achievement_unlocks as viewer_unlock').select('viewer_unlock.achievement_key')
                .where('viewer_unlock.account_id', '=', accountId)
                .whereRef('viewer_unlock.game_id', '=', 'unlock.game_id')
                .whereRef('viewer_unlock.achievement_key', '=', 'unlock.achievement_key'),
            ),
          ]))
          .where('unlock.unlocked_at', '>=', since).execute()
        : [],
    ])

    const identity = (id: string) => {
      const friend = byAccount.get(id)!
      return {handle: friend.handle, displayName: friend.displayName}
    }
    const items = [
      ...played.filter(row => published.has(row.game_id)).map(row => ({
        kind: 'recentlyPlayed' as const,
        at: row.last_played_at!.toISOString(),
        identity: identity(row.account_id),
        gameId: row.game_id,
        game: published.get(row.game_id),
        achievement: null,
      })),
      ...unlocks.filter(row => published.has(row.game_id)).map(row => ({
        kind: 'achievement' as const,
        at: row.unlocked_at.toISOString(),
        identity: identity(row.account_id),
        gameId: row.game_id,
        game: published.get(row.game_id),
        achievement: {key: row.achievement_key, title: row.title},
      })),
    ]
    return items
      .sort((a, b) => b.at.localeCompare(a.at) || a.gameId.localeCompare(b.gameId))
      .slice(0, ACTIVITY_LIMIT)
  }

  /**
   * Identity-scoped, not pooled across person actors. Gubic play state
   * is account-level and a session carries no acting actor, so the
   * only identity it can honestly be attributed to is the primary one
   * (actor-<accountId>, created at registration; secondary identities
   * come from identity transfer). Mutuality is therefore primary to
   * primary only: a secondary following someone, or being followed by
   * them, never completes a mutual pair. Suppression runs the other
   * way and fails closed, because the activity being shown is
   * account-level: a block in either direction between ANY person
   * actors of the two accounts, or an Invisible Focus on ANY of the
   * friend's person actors, hides the whole account.
   */
  private async friends(accountId: string) {
    const ownPrimary = `actor-${accountId}`
    const ownActors = await this.db.selectFrom('actors').select('id')
      .where('account_id', '=', accountId).where('kind', '=', 'person').where('deleted_at', 'is', null).execute()
    if (!ownActors.some(actor => actor.id === ownPrimary)) return []
    const [following, followers] = await Promise.all([
      this.db.selectFrom('follows').select('followed_actor_id')
        .where('follower_actor_id', '=', ownPrimary).where('deleted_at', 'is', null).execute(),
      this.db.selectFrom('follows').select('follower_actor_id')
        .where('followed_actor_id', '=', ownPrimary).where('deleted_at', 'is', null).execute(),
    ])
    const followerSet = new Set(followers.map(row => row.follower_actor_id))
    const mutual = [...new Set(following.map(row => row.followed_actor_id))]
      .filter(actorId => followerSet.has(actorId) && actorId !== ownPrimary)
    if (!mutual.length) return []

    // Primary person actors of other accounts only.
    const candidates = (await this.db.selectFrom('actors').select(['id', 'account_id'])
      .where('id', 'in', mutual).where('kind', '=', 'person').where('deleted_at', 'is', null).execute())
      .filter(actor => actor.account_id && actor.account_id !== accountId && actor.id === `actor-${actor.account_id}`)
    if (!candidates.length) return []

    const candidateAccounts = candidates.map(actor => actor.account_id!)
    const friendActors = await this.db.selectFrom('actors').select(['id', 'account_id'])
      .where('account_id', 'in', candidateAccounts).where('kind', '=', 'person').where('deleted_at', 'is', null).execute()
    const accountByActor = new Map(friendActors.map(actor => [actor.id, actor.account_id!]))
    const [blocks, presence] = await Promise.all([
      this.db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id'])
        .where(eb => eb.or([
          eb.and([eb('blocker_actor_id', 'in', ownActors.map(a => a.id)), eb('blocked_actor_id', 'in', friendActors.map(a => a.id))]),
          eb.and([eb('blocker_actor_id', 'in', friendActors.map(a => a.id)), eb('blocked_actor_id', 'in', ownActors.map(a => a.id))]),
        ]))
        .where('deleted_at', 'is', null).execute(),
      this.db.selectFrom('greenfield_actor_presence').select(['actor_id', 'focus_masked'])
        .where('actor_id', 'in', friendActors.map(actor => actor.id)).execute(),
    ])
    const suppressed = new Set<string>()
    for (const block of blocks) {
      for (const actorId of [block.blocker_actor_id, block.blocked_actor_id]) {
        const account = accountByActor.get(actorId)
        if (account) suppressed.add(account)
      }
    }
    for (const row of presence) {
      if (row.focus_masked) suppressed.add(accountByActor.get(row.actor_id)!)
    }
    const visible = candidates.filter(actor => !suppressed.has(actor.account_id!))
    if (!visible.length) return []

    const [accounts, identities] = await Promise.all([
      this.db.selectFrom('greenfield_accounts').select(['account_id', 'primary_handle'])
        .where('account_id', 'in', visible.map(actor => actor.account_id!)).where('status', '=', 'active').execute(),
      this.db.selectFrom('profiles').select(['actor_id', 'display_name'])
        .where('actor_id', 'in', visible.map(actor => actor.id)).where('deleted_at', 'is', null).execute(),
    ])
    const handleByAccount = new Map(accounts.map(row => [row.account_id, row.primary_handle]))
    const nameByActor = new Map(identities.map(row => [row.actor_id, row.display_name]))
    // One entry per account by construction: candidates are primary actors.
    return visible.flatMap(actor => {
      const handle = handleByAccount.get(actor.account_id!)
      return handle ? [{
        accountId: actor.account_id!,
        handle,
        displayName: nameByActor.get(actor.id)?.trim() || handle,
      }] : []
    })
  }
}
