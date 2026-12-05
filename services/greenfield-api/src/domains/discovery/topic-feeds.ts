import type {TopicFeedDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {ModerationRepository} from '../moderation/repository.js'
import type {FeedPage} from '../feeds/service.js'
import {PostRepository} from '../posts/repository.js'
import {decodeRankedCursor} from '../posts/ranked-cursor.js'
import {postFeedPage, rankedSessionRef} from './feed-page.js'

/**
 * Curated topic feeds (P10, migration 148; TikTok STEM feed, Nov 2024,
 * and the Local feed are the models).
 *
 * A topic feed is a server-curated, read-only feed over public posts:
 * - `hashtag`: posts carrying any of the feed's tags — resolved through
 *   PostRepository.listCustomFeed with a `hashtags` rule, the P3 machinery
 *   (exact token match, blocks/mutes, chrono / ranking-v1 cursors). A
 *   topic IS a hashtag in Modula, so there is no separate topic store to
 *   match against — the same rule custom feeds use.
 * - `local`: posts by authors whose public profile location matches the
 *   viewer's own profile location (same city/place label, case-insensitive).
 *   Only authors with a `public` location visibility match — a followers-
 *   or private-visibility location never places a post in anyone's Local
 *   feed. A viewer with no location on their profile, or signed out, gets
 *   an empty page with `unavailableReason: 'no-location'`; the feed DTO
 *   carries `requiresLocation: true` so the client can explain that.
 *
 * Feeds are curated, not user-created: the registry is seeded by migration
 * (STEM + Local) and there is no create/update endpoint in this PR — user
 * -created feeds are P3 custom feeds. The table is generic so later
 * migrations or admin tooling can add feeds without a schema change.
 */

export type TopicFeedItemsPage = FeedPage & {
  topicFeed: TopicFeedDto
  unavailableReason?: 'no-location'
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/

type TopicFeedRow = {
  slug: string
  title: string
  description: string
  icon: string | null
  kind: 'hashtag' | 'local'
  tags: string[]
  sort_order: number
}

function toDto(row: TopicFeedRow): TopicFeedDto {
  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    icon: row.icon,
    kind: row.kind,
    tags: row.kind === 'hashtag' ? [...row.tags] : [],
    requiresLocation: row.kind === 'local',
    sortOrder: row.sort_order,
  }
}

function validateSlug(raw: string): string {
  const slug = raw.trim().toLowerCase()
  if (!SLUG_PATTERN.test(slug)) throw moduleError('VALIDATION_FAILED', 'Unknown topic feed')
  return slug
}

export class TopicFeedService {
  private readonly posts: PostRepository
  private readonly moderation: ModerationRepository

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
  }

  async listTopicFeeds(): Promise<TopicFeedDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_topic_feeds')
      .selectAll()
      .where('enabled', '=', true)
      .where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc')
      .orderBy('slug', 'asc')
      .execute()
    return rows.map(toDto)
  }

  async getTopicFeed(slug: string): Promise<TopicFeedDto> {
    const row = await this.findFeed(slug)
    if (!row) throw moduleError('NOT_FOUND', `Unknown topic feed: ${slug}`)
    return toDto(row)
  }

  async resolveTopicFeedItems(
    slug: string,
    viewerActorId: string | null,
    options: {limit: number; cursor: string | null; ranking: 'chrono' | 'ranking-v1'},
  ): Promise<TopicFeedItemsPage> {
    const row = await this.findFeed(slug)
    if (!row) throw moduleError('NOT_FOUND', `Unknown topic feed: ${slug}`)
    const topicFeed = toDto(row)
    const ranked = options.ranking === 'ranking-v1'
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), 50)
    decodeRankedCursor(options.cursor)
    const ref = rankedSessionRef(options.cursor)
    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    const excluded = [...new Set([...blocked, ...muted])]
    const feedId = `topic:${row.slug}`

    if (row.kind === 'hashtag') {
      const items = await this.posts.listCustomFeed(
        [{type: 'hashtags', tags: [...row.tags]}],
        limit,
        options.cursor,
        excluded,
        viewerActorId,
        {ranked, rankedReferenceTime: ref},
      )
      return {...postFeedPage(items, limit, ranked, ref, feedId, options.ranking), topicFeed}
    }

    // Local: match on the viewer's own profile location label.
    const viewerLocation = await this.viewerLocationLabel(viewerActorId)
    if (!viewerLocation) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        feedId,
        ranking: options.ranking,
        topicFeed,
        unavailableReason: 'no-location',
      }
    }
    const items = await this.posts.listLocalFeed(viewerLocation, limit, options.cursor, excluded, viewerActorId, {
      ranked,
      rankedReferenceTime: ref,
    })
    return {...postFeedPage(items, limit, ranked, ref, feedId, options.ranking), topicFeed}
  }

  private async findFeed(slug: string): Promise<TopicFeedRow | undefined> {
    const normalized = validateSlug(slug)
    return this.db
      .selectFrom('greenfield_topic_feeds')
      .selectAll()
      .where('slug', '=', normalized)
      .where('enabled', '=', true)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  }

  private async viewerLocationLabel(viewerActorId: string | null): Promise<string | null> {
    if (!viewerActorId) return null
    const row = await this.db
      .selectFrom('profiles')
      .select('location_label')
      .where('actor_id', '=', viewerActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const label = row?.location_label?.trim()
    return label ? label : null
  }
}
