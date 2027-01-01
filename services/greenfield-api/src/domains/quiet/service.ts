import type {SocialPostDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {normalizeHashtag} from '../discovery/hashtag-utils.js'
import {extractHashtags} from '../search/serializers/post.js'

/**
 * Quiet rules (X audit finds 401 and 407, migration 188 provisional).
 *
 * 401, topic rest: a topic is an explicit hashtag (migration 142), so a
 * rest never rests on inferred interest and the reason is always exact --
 * the held-back post carries #tag. Rests last 24 hours from the tap, are
 * reversible at any moment, and apply ONLY to suggested/ranked surfaces
 * (For You home, the for-you feed, Explore). Chronological Following is
 * always available and untouched, as are explicit hashtag/topic timelines,
 * custom feeds and search: asking for a thing by name always wins.
 *
 * 407, reposts only: reposts never enter a Modula feed or search result
 * (post_reposts feeds counts, the viewer's reposted flag and notifications),
 * so this rule's real surface is new repost notifications, enforced by the
 * worker where the notification kind is exact. Quotes are the author's own
 * post with commentary and are never quieted by this rule. The copy the API
 * returns says exactly that, so no client has to dress it up.
 */

export const TOPIC_REST_HOURS = 24
export const MAX_ACTIVE_TOPIC_RESTS = 100
export const MAX_QUIET_AUTHORS = 500
export const MAX_REST_ALL_TAGS = 50

export type TopicRestDto = {
  tag: string
  restsUntil: string
  /** Why a post is held back, in plain words. Never an inference. */
  reason: string
  appliesTo: string[]
  neverAppliesTo: string[]
}

export type AuthorQuietDto = {
  identityId: string
  actorId: string
  handle: string
  displayName: string
  contentType: 'reposts'
  createdAt: string
  effect: string
}

const REST_APPLIES = ['For You', 'Explore']
const REST_NEVER = ['Following (chronological)', 'topic and hashtag timelines you open', 'your custom feeds', 'search']
export const REPOST_QUIET_EFFECT =
  'Reposts never enter your feed in Modula. This stops new repost notifications from this identity. Their posts and quotes are untouched.'

function restDto(tag: string, restsUntil: Date): TopicRestDto {
  return {
    tag,
    restsUntil: restsUntil.toISOString(),
    reason: `Posts carrying #${tag} are resting. A topic here is the hashtag itself, not a guess about you.`,
    appliesTo: [...REST_APPLIES],
    neverAppliesTo: [...REST_NEVER],
  }
}

/** The rested tag a post carries, or null. Exact hashtag tokens only. */
export function restedTagForText(text: string | null | undefined, rested: ReadonlySet<string>): string | null {
  if (rested.size === 0) return null
  for (const tag of extractHashtags(text)) if (rested.has(tag)) return tag
  return null
}

export function withoutRestedTopics(posts: SocialPostDto[], rested: ReadonlySet<string>): SocialPostDto[] {
  if (rested.size === 0) return posts
  return posts.filter(post => restedTagForText(post.text, rested) === null)
}

/**
 * Filter-proof scan for a ranked surface whose upstream query cannot take
 * the rest rule (the home route): pages upstream until limit+1 posts
 * survive or upstream is exhausted, mirroring FeedService's
 * collectFilteredPosts guards. The cursor always advances past the last
 * row examined, seen rows are deduped, and the bound is the same 100 pages.
 */
export async function scanWithoutRestedTopics(
  fetchUpstream: (limit: number, cursor: string | null) => Promise<SocialPostDto[]>,
  cursorFor: (post: SocialPostDto) => string,
  options: {limit: number; cursor: string | null; rested: ReadonlySet<string>},
): Promise<SocialPostDto[]> {
  if (options.rested.size === 0) return fetchUpstream(options.limit, options.cursor)
  const collected: SocialPostDto[] = []
  const seen = new Set<string>()
  const fetchLimit = Math.min(50, Math.max(options.limit, 10))
  let cursor = options.cursor
  for (let pageNo = 0; pageNo < 100 && collected.length <= options.limit; pageNo += 1) {
    const batch = await fetchUpstream(fetchLimit, cursor)
    if (batch.length === 0) break
    const upstreamHasMore = batch.length > fetchLimit
    const fresh = batch.filter(post => !seen.has(post.id))
    for (const post of fresh) seen.add(post.id)
    collected.push(...withoutRestedTopics(fresh, options.rested))
    if (!upstreamHasMore) break
    const last = batch[batch.length - 1]
    if (!last) break
    const next = cursorFor(last)
    if (next === cursor) break
    cursor = next
  }
  return collected
}

export class QuietRulesService {
  constructor(private readonly db: ModulaDb) {}

  /** Active rests only. Expired rows are pruned on read, never shown. */
  async listRests(accountId: string, now = new Date()): Promise<TopicRestDto[]> {
    await this.db.deleteFrom('greenfield_topic_rests')
      .where('account_id', '=', accountId).where('rests_until', '<=', now).execute()
    const rows = await this.db.selectFrom('greenfield_topic_rests').selectAll()
      .where('account_id', '=', accountId).orderBy('rests_until', 'asc').orderBy('tag', 'asc').execute()
    return rows.map(row => restDto(row.tag, row.rests_until))
  }

  async activeRestedTags(accountId: string | null, now = new Date()): Promise<Set<string>> {
    if (!accountId) return new Set()
    const rows = await this.db.selectFrom('greenfield_topic_rests').select('tag')
      .where('account_id', '=', accountId).where('rests_until', '>', now).execute()
    return new Set(rows.map(row => row.tag))
  }

  /** Rests are per account like the algorithm controls; feeds know an actor. */
  async activeRestedTagsForActor(actorId: string | null, now = new Date()): Promise<Set<string>> {
    if (!actorId) return new Set()
    const actor = await this.db.selectFrom('actors').select('account_id')
      .where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    return this.activeRestedTags(actor?.account_id ?? null, now)
  }

  async restTopic(accountId: string, rawTag: string, now = new Date()): Promise<TopicRestDto> {
    const [rest] = await this.restTopics(accountId, [rawTag], now)
    return rest!
  }

  /** One tap, or rest-all over the topics a surface actually suggested. */
  async restTopics(accountId: string, rawTags: unknown, now = new Date()): Promise<TopicRestDto[]> {
    if (!Array.isArray(rawTags) || rawTags.length === 0 || rawTags.length > MAX_REST_ALL_TAGS) {
      throw moduleError('VALIDATION_FAILED', `tags must be 1..${MAX_REST_ALL_TAGS} topics`)
    }
    const tags = [...new Set(rawTags.map(tag => normalizeHashtag(tag)))]
    const restsUntil = new Date(now.getTime() + TOPIC_REST_HOURS * 3_600_000)
    return this.db.transaction().execute(async trx => {
      await trx.deleteFrom('greenfield_topic_rests')
        .where('account_id', '=', accountId).where('rests_until', '<=', now).execute()
      const active = await trx.selectFrom('greenfield_topic_rests').select('tag')
        .where('account_id', '=', accountId).execute()
      const known = new Set(active.map(row => row.tag))
      const fresh = tags.filter(tag => !known.has(tag))
      if (active.length + fresh.length > MAX_ACTIVE_TOPIC_RESTS) {
        throw moduleError('VALIDATION_FAILED', `At most ${MAX_ACTIVE_TOPIC_RESTS} topics can rest at once. Wake one first.`)
      }
      const out: TopicRestDto[] = []
      for (const tag of tags) {
        // Re-resting restarts the 24 hours: the tap means "from now".
        const row = await trx.insertInto('greenfield_topic_rests')
          .values({account_id: accountId, tag, rests_until: restsUntil, created_at: now, updated_at: now})
          .onConflict(oc => oc.columns(['account_id', 'tag']).doUpdateSet({rests_until: restsUntil, updated_at: now}))
          .returningAll().executeTakeFirstOrThrow()
        out.push(restDto(row.tag, row.rests_until))
      }
      return out
    })
  }

  async wakeTopic(accountId: string, rawTag: string): Promise<{tag: string; removed: boolean}> {
    const tag = normalizeHashtag(rawTag)
    const deleted = await this.db.deleteFrom('greenfield_topic_rests')
      .where('account_id', '=', accountId).where('tag', '=', tag).executeTakeFirst()
    return {tag, removed: Number(deleted.numDeletedRows) > 0}
  }

  async listAuthorQuiet(viewerActorId: string): Promise<AuthorQuietDto[]> {
    const rows = await this.db.selectFrom('greenfield_author_content_quiet as quiet')
      .innerJoin('profiles', join => join.onRef('profiles.actor_id', '=', 'quiet.author_actor_id').on('profiles.deleted_at', 'is', null))
      .select(['quiet.author_actor_id', 'quiet.content_type', 'quiet.created_at', 'profiles.id as identity_id', 'profiles.handle', 'profiles.display_name'])
      .where('quiet.viewer_actor_id', '=', viewerActorId)
      .orderBy('quiet.created_at', 'desc').execute()
    return rows.map(row => ({
      identityId: row.identity_id, actorId: row.author_actor_id, handle: row.handle,
      displayName: row.display_name, contentType: row.content_type,
      createdAt: row.created_at.toISOString(), effect: REPOST_QUIET_EFFECT,
    }))
  }

  /** identityId is the identity (profiles) id clients already hold. */
  async quietReposts(viewerActorId: string, identityId: string): Promise<AuthorQuietDto> {
    const identity = await this.identity(identityId)
    if (identity.actor_id === viewerActorId) throw moduleError('VALIDATION_FAILED', 'You cannot quiet your own reposts')
    const existing = await this.db.selectFrom('greenfield_author_content_quiet').selectAll()
      .where('viewer_actor_id', '=', viewerActorId).where('author_actor_id', '=', identity.actor_id)
      .where('content_type', '=', 'reposts').executeTakeFirst()
    if (!existing) {
      const count = await this.db.selectFrom('greenfield_author_content_quiet')
        .select(({fn}) => fn.countAll<number>().as('count')).where('viewer_actor_id', '=', viewerActorId).executeTakeFirstOrThrow()
      if (Number(count.count) >= MAX_QUIET_AUTHORS) throw moduleError('VALIDATION_FAILED', `At most ${MAX_QUIET_AUTHORS} quiet rules. Remove one first.`)
    }
    const row = existing ?? await this.db.insertInto('greenfield_author_content_quiet')
      .values({viewer_actor_id: viewerActorId, author_actor_id: identity.actor_id, content_type: 'reposts'})
      .onConflict(oc => oc.columns(['viewer_actor_id', 'author_actor_id', 'content_type']).doNothing())
      .returningAll().executeTakeFirst()
      ?? await this.db.selectFrom('greenfield_author_content_quiet').selectAll()
        .where('viewer_actor_id', '=', viewerActorId).where('author_actor_id', '=', identity.actor_id)
        .where('content_type', '=', 'reposts').executeTakeFirstOrThrow()
    return {
      identityId: identity.id, actorId: identity.actor_id, handle: identity.handle,
      displayName: identity.display_name, contentType: 'reposts',
      createdAt: row.created_at.toISOString(), effect: REPOST_QUIET_EFFECT,
    }
  }

  async unquietReposts(viewerActorId: string, identityId: string): Promise<{identityId: string; removed: boolean}> {
    const identity = await this.identity(identityId)
    const deleted = await this.db.deleteFrom('greenfield_author_content_quiet')
      .where('viewer_actor_id', '=', viewerActorId).where('author_actor_id', '=', identity.actor_id)
      .where('content_type', '=', 'reposts').executeTakeFirst()
    return {identityId: identity.id, removed: Number(deleted.numDeletedRows) > 0}
  }

  private async identity(identityId: string) {
    if (!identityId || identityId.length > 200) throw moduleError('VALIDATION_FAILED', 'Unknown identity')
    const row = await this.db.selectFrom('profiles').select(['id', 'actor_id', 'handle', 'display_name'])
      .where('id', '=', identityId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'Unknown identity')
    return row
  }
}
