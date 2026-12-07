import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {RecapCard, RecapPostRef, YearRecapDto, YearRecapListItemDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'

/**
 * Year in Review / Recap (P20, FEATURES.md §12) — YouTube Recap 2026
 * model, Modula way: a personalised annual recap of up to 13 cards,
 * generated from data that already exists. No new data collection.
 *
 * Sources (all reads are scoped to the requesting account or that
 * account's actor ids — nothing about any other account is ever read,
 * except the handles of accounts that engaged with the owner's posts,
 * which the owner already sees in notifications):
 * - posts: top posts (engagement = like + reaction + reply + repost
 *   counts), first post, monthly rhythm, posting streak, hashtags.
 * - greenfield_reactions: reactions received / given, by type.
 * - greenfield_comments: comments received / written; top fans.
 * - follows: followers gained, follows made, first follower, follower
 *   milestones (walked from follow/unfollow events as known now).
 * - greenfield_creator_post_views: post views + reach (migration 134;
 *   deduped per viewer per day; views before tracking began do not
 *   exist, so mostViewed reports viewTrackingSince).
 * - greenfield_story_groups / _items: stories posted.
 * - reels: reels posted, top reel by likes (reel views are not tracked).
 * - greenfield_gubic_play_sessions: most-played games — the Modula
 *   mapping of "most-listened". There is no listening data in Modula.
 * - greenfield_moliboo_care_actions / _events / _genesis_instances:
 *   top Moliboo moments, care streaks, born/revealed this year.
 *
 * Snapshots: one row per (account, year) in greenfield_year_recaps
 * (migration 159). A snapshot generated after the year ended is final
 * and is never recomputed on read; while the year is still running the
 * stored snapshot refreshes at most once an hour. POST regenerate always
 * recomputes (data corrections). Sharing is opt-in per year via an
 * unguessable share token; share create/rotate/revoke are audit-logged.
 */

export const MAX_RECAP_CARDS = 13
export const RECAP_MIN_YEAR = 2000
/** While the year is still running, a stored snapshot is fresh for 1h. */
export const RECAP_FRESH_MS = 60 * 60 * 1000
/** Hashtag ranking reads at most this many of the year's post texts. */
export const RECAP_HASHTAG_POST_LIMIT = 2000
/** A top fan earns the badge at this much engagement on the owner's posts. */
export const RECAP_TOP_FAN_BADGE_THRESHOLD = 10
export const RECAP_MILESTONE_THRESHOLDS = [10, 50, 100, 500, 1000, 5000, 10000]

const TOP_POSTS_LIMIT = 3
const TOP_GAMES_LIMIT = 3
const TOP_FANS_LIMIT = 3
const TOP_EVENT_TYPES_LIMIT = 5
const TOP_HASHTAGS_LIMIT = 5

type RecapRow = Database['greenfield_year_recaps']

type StoredRecap = {
  recapId: string
  accountId: string
  year: number
  payload: YearRecapPayload
  cardCount: number
  complete: boolean
  shareToken: string | null
  shareCreatedAt: Date | null
  generatedAt: Date
}

/** What is stored in the payload JSONB (share state lives in columns). */
type YearRecapPayload = {
  accountId: string
  year: number
  complete: boolean
  windowStart: string
  windowEnd: string
  generatedAt: string
  cardCount: number
  cards: RecapCard[]
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseStoredPayload(value: unknown): YearRecapPayload | null {
  const parsed: unknown = typeof value === 'string' ? safeJsonParse(value) : value
  if (!isRecord(parsed)) return null
  if (typeof parsed.year !== 'number' || !Array.isArray(parsed.cards)) return null
  if (typeof parsed.cardCount !== 'number' || typeof parsed.complete !== 'boolean') return null
  if (typeof parsed.windowStart !== 'string' || typeof parsed.windowEnd !== 'string') return null
  if (typeof parsed.generatedAt !== 'string' || typeof parsed.accountId !== 'string') return null
  return parsed as unknown as YearRecapPayload
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}

function excerptOf(text: string | null | undefined, maxLength = 140): string | null {
  if (!text) return null
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}…` : collapsed
}

function isoDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function utcDayKey(date: Date): string {
  return isoDateOnly(date)
}

/** Longest run of consecutive UTC days in a set of YYYY-MM-DD keys. */
export function longestDayStreak(dayKeys: Iterable<string>): number {
  const days = [...new Set(dayKeys)].sort()
  if (days.length === 0) return 0
  let best = 1
  let run = 1
  for (let i = 1; i < days.length; i += 1) {
    const prev = Date.parse(`${days[i - 1] ?? ''}T00:00:00.000Z`)
    const cur = Date.parse(`${days[i] ?? ''}T00:00:00.000Z`)
    if (cur - prev === 24 * 60 * 60 * 1000) {
      run += 1
      if (run > best) best = run
    } else {
      run = 1
    }
  }
  return best
}

/**
 * Resolve the recap window for a year. `year` must be an integer between
 * 2000 and the current UTC year; a future year is rejected (there is no
 * year to summarise). A past year covers the whole year; the current year
 * covers 1 January to now, and `complete` is false.
 */
export function recapYearWindow(year: unknown, now: Date): {year: number; start: Date; end: Date; complete: boolean} {
  if (typeof year !== 'number' || !Number.isInteger(year)) throw domainError('VALIDATION_FAILED', 'year must be an integer')
  const currentYear = now.getUTCFullYear()
  if (year < RECAP_MIN_YEAR || year > currentYear) {
    throw domainError('VALIDATION_FAILED', `year must be between ${RECAP_MIN_YEAR} and ${currentYear}`)
  }
  const start = new Date(Date.UTC(year, 0, 1))
  const complete = year < currentYear
  const end = complete ? new Date(Date.UTC(year + 1, 0, 1)) : now
  return {year, start, end, complete}
}

export function parseRecapYearParam(value: unknown, now: Date): number {
  if (typeof value !== 'string' || !/^\d{4}$/.test(value)) {
    throw domainError('VALIDATION_FAILED', 'year must be a four-digit year')
  }
  return recapYearWindow(Number(value), now).year
}

type PostRow = {
  id: string
  kind: string
  text: string | null
  like_count: number
  reaction_count: number
  reply_count: number
  repost_count: number
  created_at: Date
}

function toPostRef(row: PostRow): RecapPostRef {
  return {
    postId: row.id,
    excerpt: excerptOf(row.text),
    kind: row.kind as RecapPostRef['kind'],
    createdAt: row.created_at.toISOString(),
    likeCount: row.like_count,
    reactionCount: row.reaction_count,
    replyCount: row.reply_count,
    repostCount: row.repost_count,
  }
}

export class YearRecapService {
  constructor(private readonly db: ModulaDb) {}

  async getRecap(accountId: string, year: number, now = new Date()): Promise<YearRecapDto> {
    const window = recapYearWindow(year, now)
    const stored = await this.loadStored(accountId, year)
    if (stored) {
      // A snapshot generated after the year ended is final.
      if (stored.complete) return this.toDto(stored)
      // The year ended since the snapshot was generated: refresh.
      if (window.complete) return this.generateAndStore(accountId, window, now)
      // While the year runs, a fresh snapshot is served as-is.
      if (now.getTime() - stored.generatedAt.getTime() < RECAP_FRESH_MS) return this.toDto(stored)
      return this.generateAndStore(accountId, window, now)
    }
    return this.generateAndStore(accountId, window, now)
  }

  async regenerateRecap(accountId: string, year: number, now = new Date()): Promise<YearRecapDto> {
    const window = recapYearWindow(year, now)
    return this.generateAndStore(accountId, window, now)
  }

  async listRecapYears(accountId: string, now = new Date()): Promise<YearRecapListItemDto[]> {
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('created_at')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!account) throw domainError('NOT_FOUND', 'Account not found')
    const firstYear = account.created_at.getUTCFullYear()
    const currentYear = now.getUTCFullYear()
    const stored = await this.db
      .selectFrom('greenfield_year_recaps')
      .select(['year', 'complete', 'generated_at', 'card_count'])
      .where('account_id', '=', accountId)
      .execute()
    const byYear = new Map(stored.map(row => [row.year, row]))
    const years: YearRecapListItemDto[] = []
    for (let year = firstYear; year <= currentYear; year += 1) {
      const row = byYear.get(year)
      years.push({
        year,
        complete: year < currentYear,
        hasRecap: Boolean(row),
        generatedAt: row ? row.generated_at.toISOString() : null,
        cardCount: row ? row.card_count : null,
      })
    }
    return years
  }

  /** Create (or rotate) the share token for a year. Generates first if needed. */
  async createShare(accountId: string, year: number, actorId: string, now = new Date()): Promise<YearRecapDto> {
    const recap = await this.getRecap(accountId, year, now)
    const stored = await this.loadStored(accountId, year)
    if (!stored) throw domainError('NOT_FOUND', 'Recap not found')
    const rotated = stored.shareToken !== null
    const shareToken = randomUUID()
    await this.db
      .updateTable('greenfield_year_recaps')
      .set({share_token: shareToken, share_created_at: now, updated_at: now})
      .where('recap_id', '=', stored.recapId)
      .execute()
    await new AuditRepository(this.db).append(rotated ? 'recap.share-rotated' : 'recap.share-created', {year}, {
      type: 'yearRecap', id: stored.recapId, actorId,
    }, {accountId})
    return {...recap, shareToken, shareCreatedAt: now.toISOString()}
  }

  async revokeShare(accountId: string, year: number, actorId: string, now = new Date()): Promise<YearRecapDto> {
    recapYearWindow(year, now)
    const stored = await this.loadStored(accountId, year)
    if (!stored) throw domainError('NOT_FOUND', 'Recap not found')
    await this.db
      .updateTable('greenfield_year_recaps')
      .set({share_token: null, share_created_at: null, updated_at: now})
      .where('recap_id', '=', stored.recapId)
      .execute()
    await new AuditRepository(this.db).append('recap.share-revoked', {year}, {
      type: 'yearRecap', id: stored.recapId, actorId,
    }, {accountId})
    return this.toDto({...stored, shareToken: null, shareCreatedAt: null})
  }

  /** Public read of a shared recap. No auth: the token IS the capability. */
  async getSharedRecap(shareToken: string): Promise<YearRecapDto> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(shareToken)) {
      throw domainError('NOT_FOUND', 'Shared recap not found')
    }
    const stored = await this.loadStoredByShareToken(shareToken)
    if (!stored) throw domainError('NOT_FOUND', 'Shared recap not found')
    const dto = this.toDto(stored)
    // The caller already holds the token; never echo it back.
    return {...dto, shareToken: null, shareCreatedAt: null}
  }

  private toDto(stored: StoredRecap): YearRecapDto {
    return {
      ...stored.payload,
      shareToken: stored.shareToken,
      shareCreatedAt: stored.shareCreatedAt ? stored.shareCreatedAt.toISOString() : null,
    }
  }

  private async loadStored(accountId: string, year: number): Promise<StoredRecap | null> {
    const row = await this.db
      .selectFrom('greenfield_year_recaps')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('year', '=', year)
      .executeTakeFirst()
    return row ? this.toStored(row) : null
  }

  private async loadStoredByShareToken(shareToken: string): Promise<StoredRecap | null> {
    const row = await this.db
      .selectFrom('greenfield_year_recaps')
      .selectAll()
      .where('share_token', '=', shareToken)
      .executeTakeFirst()
    return row ? this.toStored(row) : null
  }

  private toStored(row: RecapRow): StoredRecap | null {
    const payload = parseStoredPayload(row.payload)
    if (!payload) return null
    return {
      recapId: row.recap_id,
      accountId: row.account_id,
      year: row.year,
      payload,
      cardCount: row.card_count,
      complete: row.complete,
      shareToken: row.share_token,
      shareCreatedAt: row.share_created_at,
      generatedAt: row.generated_at,
    }
  }

  private async generateAndStore(
    accountId: string,
    window: {year: number; start: Date; end: Date; complete: boolean},
    now: Date,
  ): Promise<YearRecapDto> {
    const cards = await this.computeCards(accountId, window)
    const payload: YearRecapPayload = {
      accountId,
      year: window.year,
      complete: window.complete,
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      generatedAt: now.toISOString(),
      cardCount: cards.length,
      cards,
    }
    const existing = await this.loadStored(accountId, window.year)
    if (existing) {
      await this.db
        .updateTable('greenfield_year_recaps')
        .set({payload: JSON.stringify(payload), card_count: cards.length, complete: window.complete, generated_at: now, updated_at: now})
        .where('recap_id', '=', existing.recapId)
        .execute()
      return {...payload, shareToken: existing.shareToken, shareCreatedAt: existing.shareCreatedAt ? existing.shareCreatedAt.toISOString() : null}
    }
    const recapId = randomUUID()
    await this.db
      .insertInto('greenfield_year_recaps')
      .values({
        recap_id: recapId, account_id: accountId, year: window.year,
        payload: JSON.stringify(payload), card_count: cards.length,
        complete: window.complete, share_token: null, share_created_at: null,
        generated_at: now, updated_at: now,
      })
      .execute()
    return {...payload, shareToken: null, shareCreatedAt: null}
  }

  private async actorIdsForAccount(accountId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .execute()
    return rows.map(row => row.id)
  }

  private async handlesForActors(actorIds: string[]): Promise<Map<string, string>> {
    const handles = new Map<string, string>()
    if (actorIds.length === 0) return handles
    const rows = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle'])
      .where('actor_id', 'in', actorIds)
      .execute()
    for (const row of rows) handles.set(row.actor_id, row.handle)
    return handles
  }

  private async computeCards(
    accountId: string,
    window: {year: number; start: Date; end: Date; complete: boolean},
  ): Promise<RecapCard[]> {
    const {start, end} = window
    const actorIds = await this.actorIdsForAccount(accountId)
    if (actorIds.length === 0) {
      return [emptyYearInNumbersCard()]
    }
    const startDate = isoDateOnly(start)
    // viewed_date is a UTC calendar day: the exclusive end is the day after
    // the window end for a running year (so today's views count), and the
    // 1 January after the year for a complete year.
    const endDate = isoDateOnly(window.complete ? end : new Date(end.getTime() + 24 * 60 * 60 * 1000))

    const [
      ownPosts,
      topPosts,
      firstPost,
      reactionsReceived,
      reactionsGiven,
      commentsReceived,
      commentsWritten,
      follows,
      views,
      viewTrackingSince,
      storyCounts,
      reelCounts,
      topReel,
      games,
      careActions,
      molibooEvents,
      genesis,
    ] = await Promise.all([
      this.listOwnPostDates(actorIds, start, end),
      this.listTopPosts(actorIds, start, end),
      this.firstOwnPost(actorIds, start, end),
      this.countReactionsReceived(actorIds, start, end),
      this.countReactionsGiven(actorIds, start, end),
      this.countCommentsReceived(actorIds, start, end),
      this.countCommentsWritten(actorIds, start, end),
      this.listFollows(actorIds, end),
      this.listViews(actorIds, startDate, endDate),
      this.viewTrackingSince(actorIds),
      this.countStories(actorIds, start, end),
      this.countReels(actorIds, start, end),
      this.topReel(actorIds, start, end),
      this.listTopGames(accountId, start, end),
      this.listCareActions(accountId, startDate, endDate),
      this.listMolibooEvents(accountId, start, end),
      this.loadGenesis(accountId),
    ])

    const cards: RecapCard[] = []
    // Followers gained = follows created in the window, even if the
    // follower later unfollowed: they were still gained that year.
    const followersGained = follows.filter(f => actorIds.includes(f.followed_actor_id)
      && f.created_at >= start && f.created_at < end).length
    const followsMade = follows.filter(f => actorIds.includes(f.follower_actor_id)
      && f.created_at >= start && f.created_at < end).length
    const careDays = new Set(careActions.map(a => a.performed_at.toISOString().slice(0, 10)))

    cards.push({
      kind: 'yearInNumbers',
      posts: ownPosts.length,
      reactionsReceived: reactionsReceived.total,
      commentsReceived,
      commentsWritten,
      reactionsGiven: reactionsGiven.total,
      followersGained,
      followsMade,
      postViews: views.length,
      postReach: new Set(views.map(v => v.viewer_actor_id)).size,
      storiesPosted: storyCounts.groups,
      reelsPosted: reelCounts,
      gamesPlayed: games.reduce((sum, g) => sum + g.sessions, 0),
      molibooCareDays: careDays.size,
    })

    if (topPosts.length > 0) cards.push({kind: 'topPosts', posts: topPosts})
    const molibooBornThisYear = Boolean(genesis && genesis.born_at >= start && genesis.born_at < end)
    const molibooRevealedThisYear = Boolean(genesis?.revealed_at && genesis.revealed_at >= start && genesis.revealed_at < end)
    if (molibooBornThisYear || molibooRevealedThisYear || careActions.length > 0 || molibooEvents.length > 0) {
      cards.push(this.molibooCard(genesis, careActions, molibooEvents, window))
    }
    if (games.length > 0) cards.push({kind: 'mostPlayed', games})
    if (topReel) cards.push({kind: 'topReel', ...topReel})
    if (reactionsGiven.total > 0 || reactionsReceived.total > 0) {
      cards.push({
        kind: 'topReaction',
        mostGiven: reactionsGiven.byType[0] ?? null,
        mostReceived: reactionsReceived.byType[0] ?? null,
      })
    }
    const fans = await this.topFans(actorIds, start, end)
    if (fans.length > 0) {
      cards.push({
        kind: 'biggestFans',
        fans,
        topFanBadge: (fans[0]?.total ?? 0) >= RECAP_TOP_FAN_BADGE_THRESHOLD,
      })
    }
    const firstFollower = follows
      .filter(f => actorIds.includes(f.followed_actor_id) && f.created_at >= start && f.created_at < end)
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())[0]
    if (firstPost || firstFollower || molibooBornThisYear) {
      const handles = firstFollower ? await this.handlesForActors([firstFollower.follower_actor_id]) : new Map()
      cards.push({
        kind: 'firsts',
        firstPost: firstPost ? toPostRef(firstPost) : null,
        firstFollowerHandle: firstFollower ? (handles.get(firstFollower.follower_actor_id) ?? null) : null,
        firstFollowerAt: firstFollower ? firstFollower.created_at.toISOString() : null,
        molibooBornAt: genesis && genesis.born_at >= start && genesis.born_at < end ? genesis.born_at.toISOString() : null,
      })
    }
    if (ownPosts.length > 0) {
      const months = Array.from({length: 12}, (_, i) => ({month: i + 1, posts: 0}))
      for (const date of ownPosts) {
        const slot = months[date.getUTCMonth()]
        if (slot) slot.posts += 1
      }
      cards.push({kind: 'monthlyRhythm', months})
      const hashtags = await this.topHashtags(actorIds, start, end)
      if (hashtags.length > 0) cards.push({kind: 'topHashtags', hashtags})
    }
    const milestones = followerMilestones(follows, actorIds, start, end)
    if (milestones.length > 0) cards.push({kind: 'milestones', milestones})
    const postingStreak = longestDayStreak(ownPosts.map(d => utcDayKey(d)))
    const careStreak = longestDayStreak(careDays)
    if (postingStreak >= 2 || careStreak >= 2) {
      cards.push({kind: 'streaks', longestPostingStreakDays: postingStreak, longestCareStreakDays: careStreak})
    }
    if (views.length > 0) {
      const byPost = new Map<string, number>()
      for (const view of views) byPost.set(view.post_id, (byPost.get(view.post_id) ?? 0) + 1)
      const [topPostId, topViews] = [...byPost.entries()].sort((a, b) => b[1] - a[1])[0] ?? []
      let topPost: (RecapPostRef & {views: number}) | null = null
      if (topPostId && topViews) {
        const row = await this.db.selectFrom('posts').selectAll().where('id', '=', topPostId).executeTakeFirst()
        if (row) topPost = {...toPostRef(row as PostRow), views: topViews}
      }
      cards.push({
        kind: 'mostViewed',
        totalViews: views.length,
        reach: new Set(views.map(v => v.viewer_actor_id)).size,
        viewTrackingSince,
        topPost,
      })
    }
    return cards.slice(0, MAX_RECAP_CARDS)
  }

  private molibooCard(
    genesis: {name: string | null; born_at: Date; revealed_at: Date | null} | null,
    careActions: {action: string; performed_at: Date}[],
    molibooEvents: {event_type: string}[],
    window: {start: Date; end: Date},
  ): RecapCard {
    const byAction = new Map<string, {days: Set<string>; total: number}>()
    for (const action of careActions) {
      const slot = byAction.get(action.action) ?? {days: new Set<string>(), total: 0}
      slot.days.add(action.performed_at.toISOString().slice(0, 10))
      slot.total += 1
      byAction.set(action.action, slot)
    }
    const careByAction = (['feed', 'play', 'groom', 'chat'] as const)
      .map(action => {
        const slot = byAction.get(action)
        return slot ? {action, days: slot.days.size, total: slot.total} : null
      })
      .filter((entry): entry is {action: 'feed' | 'play' | 'groom' | 'chat'; days: number; total: number} => entry !== null)
    const eventCounts = new Map<string, number>()
    for (const event of molibooEvents) eventCounts.set(event.event_type, (eventCounts.get(event.event_type) ?? 0) + 1)
    const topEventTypes = [...eventCounts.entries()]
      .map(([eventType, count]) => ({eventType, count}))
      .sort((a, b) => b.count - a.count)
      .slice(0, TOP_EVENT_TYPES_LIMIT)
    const careDays = new Set(careActions.map(a => a.performed_at.toISOString().slice(0, 10)))
    return {
      kind: 'topMolibooMoments',
      molibooName: genesis?.name ?? null,
      bornThisYear: Boolean(genesis && genesis.born_at >= window.start && genesis.born_at < window.end),
      revealedThisYear: Boolean(genesis?.revealed_at && genesis.revealed_at >= window.start && genesis.revealed_at < window.end),
      careByAction,
      longestCareStreakDays: longestDayStreak(careDays),
      topEventTypes,
    }
  }

  private async listOwnPostDates(actorIds: string[], start: Date, end: Date): Promise<Date[]> {
    const rows = await this.db
      .selectFrom('posts')
      .select('created_at')
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .execute()
    return rows.map(row => row.created_at)
  }

  private async listTopPosts(actorIds: string[], start: Date, end: Date): Promise<RecapPostRef[]> {
    const rows = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .orderBy(sql`posts.like_count + posts.reaction_count + posts.reply_count + posts.repost_count`, 'desc')
      .orderBy('created_at', 'desc')
      .limit(TOP_POSTS_LIMIT)
      .execute()
    return rows.map(row => toPostRef(row as PostRow))
  }

  private async firstOwnPost(actorIds: string[], start: Date, end: Date): Promise<PostRow | null> {
    const row = await this.db
      .selectFrom('posts')
      .selectAll()
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst()
    return (row as PostRow | undefined) ?? null
  }

  private async countReactionsReceived(actorIds: string[], start: Date, end: Date): Promise<{total: number; byType: {reactionType: string; count: number}[]}> {
    const rows = await this.db
      .selectFrom('greenfield_reactions')
      .innerJoin('posts', 'posts.id', 'greenfield_reactions.post_id')
      .select(({fn}) => [fn.countAll<number>().as('count'), 'greenfield_reactions.reaction_type'])
      .where('posts.author_actor_id', 'in', actorIds)
      .where('posts.deleted_at', 'is', null)
      .where('greenfield_reactions.created_at', '>=', start)
      .where('greenfield_reactions.created_at', '<', end)
      .groupBy('greenfield_reactions.reaction_type')
      .orderBy(sql`count(*)`, 'desc')
      .execute()
    const byType = rows.map(row => ({reactionType: row.reaction_type, count: Number(row.count)}))
    return {total: byType.reduce((sum, entry) => sum + entry.count, 0), byType}
  }

  private async countReactionsGiven(actorIds: string[], start: Date, end: Date): Promise<{total: number; byType: {reactionType: string; count: number}[]}> {
    const rows = await this.db
      .selectFrom('greenfield_reactions')
      .select(({fn}) => [fn.countAll<number>().as('count'), 'reaction_type'])
      .where('actor_id', 'in', actorIds)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .groupBy('reaction_type')
      .orderBy(sql`count(*)`, 'desc')
      .execute()
    const byType = rows.map(row => ({reactionType: row.reaction_type, count: Number(row.count)}))
    return {total: byType.reduce((sum, entry) => sum + entry.count, 0), byType}
  }

  private async countCommentsReceived(actorIds: string[], start: Date, end: Date): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_comments')
      .innerJoin('posts', 'posts.id', 'greenfield_comments.post_id')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('posts.author_actor_id', 'in', actorIds)
      .where('posts.deleted_at', 'is', null)
      .where('greenfield_comments.author_actor_id', 'not in', actorIds)
      .where('greenfield_comments.deleted_at', 'is', null)
      .where('greenfield_comments.created_at', '>=', start)
      .where('greenfield_comments.created_at', '<', end)
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  private async countCommentsWritten(actorIds: string[], start: Date, end: Date): Promise<number> {
    const row = await this.db
      .selectFrom('greenfield_comments')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  private async listFollows(actorIds: string[], end: Date): Promise<{follower_actor_id: string; followed_actor_id: string; created_at: Date; deleted_at: Date | null}[]> {
    // No lower bound: follower milestones need the pre-year baseline.
    const rows = await this.db
      .selectFrom('follows')
      .select(['follower_actor_id', 'followed_actor_id', 'created_at', 'deleted_at'])
      .where(eb => eb.or([
        eb('followed_actor_id', 'in', actorIds),
        eb('follower_actor_id', 'in', actorIds),
      ]))
      .where('created_at', '<', end)
      .execute()
    return rows
  }

  private async listViews(actorIds: string[], startDate: string, endDate: string): Promise<{post_id: string; viewer_actor_id: string}[]> {
    const rows = await this.db
      .selectFrom('greenfield_creator_post_views')
      .innerJoin('posts', 'posts.id', 'greenfield_creator_post_views.post_id')
      .select(['greenfield_creator_post_views.post_id', 'greenfield_creator_post_views.viewer_actor_id'])
      .where('posts.author_actor_id', 'in', actorIds)
      .where('posts.deleted_at', 'is', null)
      // viewed_date is a DATE column: compare as dates, not timestamps.
      .where(sql<boolean>`greenfield_creator_post_views.viewed_date >= ${startDate}::date`)
      .where(sql<boolean>`greenfield_creator_post_views.viewed_date < ${endDate}::date`)
      .execute()
    return rows
  }

  private async viewTrackingSince(actorIds: string[]): Promise<string | null> {
    const row = await this.db
      .selectFrom('greenfield_creator_post_views')
      .innerJoin('posts', 'posts.id', 'greenfield_creator_post_views.post_id')
      .select(({fn}) => fn.min('greenfield_creator_post_views.viewed_date').as('since'))
      .where('posts.author_actor_id', 'in', actorIds)
      .where('posts.deleted_at', 'is', null)
      .executeTakeFirst()
    const since = row?.since as Date | string | null | undefined
    if (!since) return null
    return since instanceof Date ? isoDateOnly(since) : String(since).slice(0, 10)
  }

  private async countStories(actorIds: string[], start: Date, end: Date): Promise<{groups: number}> {
    const groups = await this.db
      .selectFrom('greenfield_story_groups')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('owner_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .executeTakeFirst()
    return {groups: Number(groups?.count ?? 0)}
  }

  private async countReels(actorIds: string[], start: Date, end: Date): Promise<number> {
    const row = await this.db
      .selectFrom('reels')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  private async topReel(actorIds: string[], start: Date, end: Date): Promise<{reelId: string; caption: string; likeCount: number; replyCount: number; createdAt: string} | null> {
    const row = await this.db
      .selectFrom('reels')
      .selectAll()
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .orderBy('like_count', 'desc')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (!row) return null
    return {reelId: row.id, caption: row.caption, likeCount: row.like_count, replyCount: row.reply_count, createdAt: row.created_at.toISOString()}
  }

  private async listTopGames(accountId: string, start: Date, end: Date): Promise<{gameId: string; genre: string; sessions: number; totalPlaySeconds: number; firstPlayedAt: string; lastPlayedAt: string}[]> {
    const rows = await this.db
      .selectFrom('greenfield_gubic_play_sessions')
      .innerJoin('greenfield_game_catalogue_entries', 'greenfield_game_catalogue_entries.game_id', 'greenfield_gubic_play_sessions.game_id')
      .select(({fn}) => [
        'greenfield_gubic_play_sessions.game_id',
        'greenfield_game_catalogue_entries.genre',
        fn.countAll<number>().as('sessions'),
        fn.sum<number>('greenfield_gubic_play_sessions.duration_seconds').as('totalPlaySeconds'),
        fn.min('greenfield_gubic_play_sessions.started_at').as('firstPlayedAt'),
        fn.max('greenfield_gubic_play_sessions.started_at').as('lastPlayedAt'),
      ])
      .where('greenfield_gubic_play_sessions.account_id', '=', accountId)
      .where('greenfield_gubic_play_sessions.started_at', '>=', start)
      .where('greenfield_gubic_play_sessions.started_at', '<', end)
      .groupBy(['greenfield_gubic_play_sessions.game_id', 'greenfield_game_catalogue_entries.genre'])
      .orderBy(sql`count(*)`, 'desc')
      .orderBy(sql`sum(greenfield_gubic_play_sessions.duration_seconds)`, 'desc')
      .limit(TOP_GAMES_LIMIT)
      .execute()
    return rows.map(row => ({
      gameId: row.game_id,
      genre: row.genre,
      sessions: Number(row.sessions),
      totalPlaySeconds: Number(row.totalPlaySeconds ?? 0),
      firstPlayedAt: (row.firstPlayedAt as Date).toISOString(),
      lastPlayedAt: (row.lastPlayedAt as Date).toISOString(),
    }))
  }

  private async listCareActions(accountId: string, startDate: string, endDate: string): Promise<{action: string; performed_at: Date}[]> {
    const rows = await this.db
      .selectFrom('greenfield_moliboo_care_actions')
      .select(['action', 'performed_at'])
      .where('account_id', '=', accountId)
      // performed_at is a DATE column: a timestamptz parameter would be
      // coerced to DATE by Postgres, truncating a running year's `now`
      // to the day boundary and dropping today's rows. Compare as dates.
      .where(sql<boolean>`performed_at >= ${startDate}::date`)
      .where(sql<boolean>`performed_at < ${endDate}::date`)
      .execute()
    return rows.map(row => ({action: row.action, performed_at: row.performed_at instanceof Date ? row.performed_at : new Date(row.performed_at)}))
  }

  private async listMolibooEvents(accountId: string, start: Date, end: Date): Promise<{event_type: string}[]> {
    const rows = await this.db
      .selectFrom('greenfield_moliboo_events')
      .select('event_type')
      .where('account_id', '=', accountId)
      .where('occurred_at', '>=', start)
      .where('occurred_at', '<', end)
      .execute()
    return rows
  }

  private async loadGenesis(accountId: string): Promise<{name: string | null; born_at: Date; revealed_at: Date | null} | null> {
    const row = await this.db
      .selectFrom('greenfield_moliboo_genesis_instances')
      .select(['name', 'born_at', 'revealed_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    return row ?? null
  }

  private async topFans(actorIds: string[], start: Date, end: Date): Promise<{handle: string | null; actorId: string; reactions: number; comments: number; total: number}[]> {
    const [reactionRows, commentRows] = await Promise.all([
      this.db
        .selectFrom('greenfield_reactions')
        .innerJoin('posts', 'posts.id', 'greenfield_reactions.post_id')
        .select(({fn}) => [fn.countAll<number>().as('count'), 'greenfield_reactions.actor_id'])
        .where('posts.author_actor_id', 'in', actorIds)
        .where('posts.deleted_at', 'is', null)
        .where('greenfield_reactions.actor_id', 'not in', actorIds)
        .where('greenfield_reactions.created_at', '>=', start)
        .where('greenfield_reactions.created_at', '<', end)
        .groupBy('greenfield_reactions.actor_id')
        .execute(),
      this.db
        .selectFrom('greenfield_comments')
        .innerJoin('posts', 'posts.id', 'greenfield_comments.post_id')
        .select(({fn}) => [fn.countAll<number>().as('count'), 'greenfield_comments.author_actor_id'])
        .where('posts.author_actor_id', 'in', actorIds)
        .where('posts.deleted_at', 'is', null)
        .where('greenfield_comments.author_actor_id', 'not in', actorIds)
        .where('greenfield_comments.deleted_at', 'is', null)
        .where('greenfield_comments.created_at', '>=', start)
        .where('greenfield_comments.created_at', '<', end)
        .groupBy('greenfield_comments.author_actor_id')
        .execute(),
    ])
    const totals = new Map<string, {reactions: number; comments: number}>()
    for (const row of reactionRows) {
      const slot = totals.get(row.actor_id) ?? {reactions: 0, comments: 0}
      slot.reactions += Number(row.count)
      totals.set(row.actor_id, slot)
    }
    for (const row of commentRows) {
      const slot = totals.get(row.author_actor_id) ?? {reactions: 0, comments: 0}
      slot.comments += Number(row.count)
      totals.set(row.author_actor_id, slot)
    }
    const ranked = [...totals.entries()]
      .map(([actorId, counts]) => ({actorId, ...counts, total: counts.reactions + counts.comments}))
      .sort((a, b) => b.total - a.total)
      .slice(0, TOP_FANS_LIMIT)
    if (ranked.length === 0) return []
    const handles = await this.handlesForActors(ranked.map(entry => entry.actorId))
    return ranked.map(entry => ({handle: handles.get(entry.actorId) ?? null, ...entry}))
  }

  private async topHashtags(actorIds: string[], start: Date, end: Date): Promise<{tag: string; count: number}[]> {
    const rows = await this.db
      .selectFrom('posts')
      .select('text')
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
      .orderBy('created_at', 'desc')
      .limit(RECAP_HASHTAG_POST_LIMIT)
      .execute()
    const counts = new Map<string, number>()
    for (const row of rows) {
      if (!row.text) continue
      for (const match of row.text.matchAll(/#([\p{L}\p{N}_-]{1,80})/gu)) {
        const tag = (match[1] ?? '').toLowerCase()
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({tag, count}))
      .sort((a, b) => b.count - a.count)
      .slice(0, TOP_HASHTAGS_LIMIT)
  }
}

function emptyYearInNumbersCard(): RecapCard {
  return {
    kind: 'yearInNumbers',
    posts: 0,
    reactionsReceived: 0,
    commentsReceived: 0,
    commentsWritten: 0,
    reactionsGiven: 0,
    followersGained: 0,
    followsMade: 0,
    postViews: 0,
    postReach: 0,
    storiesPosted: 0,
    reelsPosted: 0,
    gamesPlayed: 0,
    molibooCareDays: 0,
  }
}

/**
 * Follower milestones crossed during the window. Follower counts are as
 * known now: a follow counts from its created_at, an unfollow subtracts
 * from its deleted_at. A threshold counts as crossed when the running
 * total first reaches it inside the window (and was below it at the
 * window start).
 */
export function followerMilestones(
  follows: {follower_actor_id: string; followed_actor_id: string; created_at: Date; deleted_at: Date | null}[],
  actorIds: string[],
  start: Date,
  end: Date,
): {followers: number; crossedAt: string}[] {
  const incoming = follows.filter(f => actorIds.includes(f.followed_actor_id))
  let total = incoming.filter(f => f.created_at < start && (f.deleted_at === null || f.deleted_at >= start)).length
  const events: {at: Date; delta: number}[] = []
  for (const follow of incoming) {
    if (follow.created_at >= start && follow.created_at < end) events.push({at: follow.created_at, delta: 1})
    if (follow.deleted_at && follow.deleted_at >= start && follow.deleted_at < end) events.push({at: follow.deleted_at, delta: -1})
  }
  events.sort((a, b) => a.at.getTime() - b.at.getTime() || b.delta - a.delta)
  const crossed = new Map<number, Date>()
  for (const event of events) {
    const before = total
    total += event.delta
    for (const threshold of RECAP_MILESTONE_THRESHOLDS) {
      if (!crossed.has(threshold) && before < threshold && total >= threshold) crossed.set(threshold, event.at)
    }
  }
  return [...crossed.entries()]
    .map(([followers, crossedAt]) => ({followers, crossedAt: crossedAt.toISOString()}))
    .sort((a, b) => a.followers - b.followers)
}
