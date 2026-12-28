import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import {compareSemver} from '@modula/greenfield-module-manifest'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../../database/client.js'
import {NOT_INSTALLED_STATUSES} from '../../modules/installation-status.js'
import {mutedPostIdsAcrossIdentities} from '../notifications/conversation-mute.js'

/**
 * DAILY-DIGEST-01. An account-scoped daily summary, computed on demand as
 * data only. No sending, no push, no email, no writes of any kind.
 *
 * * The window is one UTC calendar day (default: today, from midnight to
 *   now). A `date` of YYYY-MM-DD may select a past day instead.
 * * Mentions come from `greenfield_mentions`, replies from
 *   `greenfield_comments` on the account's own posts or comments, module
 *   updates from published `greenfield_module_releases` newer than the
 *   installed version, and Moliboo events from the account's own Genesis
 *   instance and certificates.
 * * Every query is scoped by the requesting account id (or by that
 *   account's actor ids). Nothing about any other account is ever read.
 * * Find 416: mentions and replies in a muted conversation are excluded
 *   in SQL, before the section limit, so a muted post that took off
 *   neither appears nor crowds clean items out of the section. This
 *   digest is account-scoped while conversation mutes are per identity,
 *   so the union of the account's current identities' mutes applies: a
 *   conversation muted as one identity never resurfaces here by
 *   switching to another. Current mutes apply to whichever day is
 *   requested, exactly as they hide existing notification-list rows;
 *   undoing the mute brings the items back. Module updates and Moliboo
 *   events are not conversations and are never touched.
 * * Deliberately read-only: installed modules are read with a direct
 *   query instead of InstallationService.listInstalled, because that
 *   method runs an identity-migration normalisation (a write). Genesis
 *   is read with a plain select, never ensureGenesisForAccount, so
 *   reading a digest can never birth a companion.
 * * Results are cached in memory per account+date+muted-conversations
 *   for 60 seconds: the mute set is part of the key, so muting or
 *   unmuting takes effect on the next read instead of after the TTL. The
 *   digest is a summary of the day so far, and a short cache keeps a
 *   morning refresh storm cheap without ever serving another account's
 *   data (the account id is part of the key). Expired entries are evicted
 *   and the cache is capped, so it cannot grow without bound.
 */

export const DAILY_DIGEST_SECTION_LIMIT = 20
const CACHE_TTL_MS = 60_000
const CACHE_MAX_ENTRIES = 256

export type DailyDigestMention = {
  kind: 'mention'
  mentionId: string
  sourceType: 'post' | 'comment'
  sourceId: string
  authorHandle: string | null
  excerpt: string | null
  createdAt: string
}

export type DailyDigestReply = {
  kind: 'reply'
  commentId: string
  postId: string
  replyTo: 'post' | 'comment'
  authorHandle: string | null
  excerpt: string
  createdAt: string
}

export type DailyDigestModuleUpdate = {
  kind: 'moduleUpdate'
  moduleId: string
  installationId: string
  installedVersion: string
  version: string
  releaseId: string
  releaseChannel: string
  publishedAt: string
}

export type DailyDigestMolibooEvent = {
  kind: 'molibooEvent'
  type: 'born' | 'revealed' | 'certificateIssued'
  registryId: string
  companionName: string | null
  certificateRegistryId: string | null
  signatureState: string | null
  occurredAt: string
}

export type DailyDigest = {
  date: string
  generatedAt: string
  windowStart: string
  windowEnd: string
  counts: {mentions: number; replies: number; moduleUpdates: number; molibooEvents: number}
  mentions: DailyDigestMention[]
  replies: DailyDigestReply[]
  moduleUpdates: DailyDigestModuleUpdate[]
  molibooEvents: DailyDigestMolibooEvent[]
}

function validationError(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/**
 * Resolve the digest window. `value` is an optional YYYY-MM-DD date;
 * without one the window is today (UTC midnight to now). A future date is
 * rejected: there is no day so far to summarise.
 */
export function digestWindow(value: string | undefined, now: Date): {date: string; start: Date; end: Date} {
  const today = startOfUtcDay(now)
  if (value === undefined) return {date: isoDate(today), start: today, end: now}
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw validationError('date must be YYYY-MM-DD')
  const parts = value.split('-').map(Number)
  const year = parts[0] ?? NaN
  const month = parts[1] ?? NaN
  const day = parts[2] ?? NaN
  const start = new Date(Date.UTC(year, month - 1, day))
  if (start.getUTCFullYear() !== year || start.getUTCMonth() !== month - 1 || start.getUTCDate() !== day) {
    throw validationError('date must be a real calendar day')
  }
  if (start > today) throw validationError('date must not be in the future')
  const next = new Date(start.getTime() + 24 * 60 * 60 * 1000)
  return {date: value, start, end: start.getTime() === today.getTime() ? now : next}
}

function excerptOf(text: string | null | undefined, maxLength = 140): string | null {
  if (!text) return null
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}…` : collapsed
}

export class DailyDigestService {
  private readonly cache = new Map<string, {at: number; value: DailyDigest}>()

  constructor(private readonly db: ModulaDb) {}

  async getDailyDigest(accountId: string, dateParam?: string, now = new Date()): Promise<DailyDigest> {
    const window = digestWindow(dateParam, now)
    const mutedPostIds = await this.mutedConversationPostIds(accountId)
    const muteFingerprint = createHash('sha256').update([...mutedPostIds].sort().join('\n')).digest('hex')
    const cacheKey = `${accountId}|${window.date}|${muteFingerprint}`
    const cached = this.cache.get(cacheKey)
    if (cached) {
      if (now.getTime() - cached.at < CACHE_TTL_MS) return cached.value
      // Expired entries are evicted, not left in the map: the key includes
      // the date, so without eviction every (account, day) ever requested
      // would keep a full digest in process memory forever.
      this.cache.delete(cacheKey)
    }
    const [mentions, replies, moduleUpdates, molibooEvents] = await Promise.all([
      this.listMentions(accountId, window.start, window.end, mutedPostIds),
      this.listReplies(accountId, window.start, window.end, mutedPostIds),
      this.listModuleUpdates(accountId, window.start, window.end),
      this.listMolibooEvents(accountId, window.start, window.end),
    ])
    const digest: DailyDigest = {
      date: window.date,
      generatedAt: now.toISOString(),
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      counts: {
        mentions: mentions.length,
        replies: replies.length,
        moduleUpdates: moduleUpdates.length,
        molibooEvents: molibooEvents.length,
      },
      mentions,
      replies,
      moduleUpdates,
      molibooEvents,
    }
    this.cacheDigest(cacheKey, {at: now.getTime(), value: digest})
    return digest
  }

  /**
   * Insert into the digest cache, evicting every expired entry and capping
   * the map at CACHE_MAX_ENTRIES (oldest entries first, in insertion
   * order), in the bounded style of the public-identity cache in
   * premium/badges.ts.
   */
  private cacheDigest(cacheKey: string, entry: {at: number; value: DailyDigest}): void {
    for (const [key, cached] of this.cache) {
      if (entry.at - cached.at >= CACHE_TTL_MS) this.cache.delete(key)
    }
    this.cache.delete(cacheKey)
    while (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    this.cache.set(cacheKey, entry)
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

  /**
   * Find 416: the union of this account's current identities' muted
   * conversations (see the header for why an account-scoped digest uses
   * the union). Read before the cache lookup so the mute set can be part
   * of the cache key.
   */
  private async mutedConversationPostIds(accountId: string): Promise<string[]> {
    const actorIds = await this.actorIdsForAccount(accountId)
    if (actorIds.length === 0) return []
    const row = await this.db
      .selectFrom('greenfield_account_app_preferences')
      .select('preferences')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    return mutedPostIdsAcrossIdentities(row?.preferences, actorIds)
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

  private async listMentions(accountId: string, start: Date, end: Date, mutedPostIds: string[]): Promise<DailyDigestMention[]> {
    let query = this.db
      .selectFrom('greenfield_mentions')
      .selectAll()
      .where('mentioned_account_id', '=', accountId)
      .where('created_at', '>=', start)
      .where('created_at', '<', end)
    if (mutedPostIds.length > 0) {
      // Find 416, in SQL before the limit: a mention in the muted post
      // itself, or in a comment on it, is not a digest mention. A comment
      // row that no longer exists resolves to nothing and stays, with no
      // excerpt, matching the notification list.
      const muted = sql.join(mutedPostIds)
      query = query.where(sql<boolean>`NOT (
        (greenfield_mentions.source_type = 'post' AND greenfield_mentions.source_id IN (${muted}))
        OR (greenfield_mentions.source_type = 'comment' AND EXISTS (
          SELECT 1 FROM greenfield_comments muted_comment
          WHERE muted_comment.comment_id = greenfield_mentions.source_id
            AND muted_comment.post_id IN (${muted})
        ))
      )`)
    }
    const rows = await query
      .orderBy('created_at', 'desc')
      .limit(DAILY_DIGEST_SECTION_LIMIT)
      .execute()
    if (rows.length === 0) return []
    const postIds = rows.filter(row => row.source_type === 'post').map(row => row.source_id)
    const commentIds = rows.filter(row => row.source_type === 'comment').map(row => row.source_id)
    const [posts, comments] = await Promise.all([
      postIds.length
        ? this.db.selectFrom('posts').select(['id', 'author_actor_id', 'text']).where('id', 'in', postIds).where('deleted_at', 'is', null).execute()
        : Promise.resolve([]),
      commentIds.length
        ? this.db.selectFrom('greenfield_comments').select(['comment_id', 'author_actor_id', 'text']).where('comment_id', 'in', commentIds).where('deleted_at', 'is', null).execute()
        : Promise.resolve([]),
    ])
    const sources = new Map<string, {authorActorId: string; text: string | null}>()
    for (const post of posts) sources.set(`post:${post.id}`, {authorActorId: post.author_actor_id, text: post.text})
    for (const comment of comments) sources.set(`comment:${comment.comment_id}`, {authorActorId: comment.author_actor_id, text: comment.text})
    const authorIds = [...new Set([...sources.values()].map(source => source.authorActorId))]
    const handles = await this.handlesForActors(authorIds)
    return rows.map(row => {
      const source = sources.get(`${row.source_type}:${row.source_id}`)
      return {
        kind: 'mention' as const,
        mentionId: row.mention_id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        authorHandle: source ? (handles.get(source.authorActorId) ?? null) : null,
        excerpt: source ? excerptOf(source.text) : null,
        createdAt: row.created_at.toISOString(),
      }
    })
  }

  private async listReplies(accountId: string, start: Date, end: Date, mutedPostIds: string[]): Promise<DailyDigestReply[]> {
    const actorIds = await this.actorIdsForAccount(accountId)
    if (actorIds.length === 0) return []
    const ownCommentIds = await this.db
      .selectFrom('greenfield_comments')
      .select('comment_id')
      .where('author_actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .execute()
    const ownCommentIdSet = new Set(ownCommentIds.map(row => row.comment_id))
    // Find 416, in SQL before both limits: no reply from a muted
    // conversation, whether it replies to the post or to a comment in it.
    let onOwnPostsQuery = this.db
      .selectFrom('greenfield_comments')
      .innerJoin('posts', 'posts.id', 'greenfield_comments.post_id')
      .select(['greenfield_comments.comment_id', 'greenfield_comments.post_id', 'greenfield_comments.author_actor_id', 'greenfield_comments.text', 'greenfield_comments.created_at'])
      .where('posts.author_actor_id', 'in', actorIds)
      .where('posts.deleted_at', 'is', null)
      .where('greenfield_comments.author_actor_id', 'not in', actorIds)
      .where('greenfield_comments.deleted_at', 'is', null)
      .where('greenfield_comments.created_at', '>=', start)
      .where('greenfield_comments.created_at', '<', end)
    if (mutedPostIds.length > 0) {
      onOwnPostsQuery = onOwnPostsQuery.where('greenfield_comments.post_id', 'not in', mutedPostIds)
    }
    const onOwnCommentsQuery = () => {
      let query = this.db
        .selectFrom('greenfield_comments')
        .select(['comment_id', 'post_id', 'author_actor_id', 'text', 'created_at', 'parent_comment_id'])
        .where('parent_comment_id', 'in', [...ownCommentIdSet])
        .where('author_actor_id', 'not in', actorIds)
        .where('deleted_at', 'is', null)
        .where('created_at', '>=', start)
        .where('created_at', '<', end)
      if (mutedPostIds.length > 0) query = query.where('post_id', 'not in', mutedPostIds)
      return query
    }
    const [onOwnPosts, onOwnComments] = await Promise.all([
      onOwnPostsQuery
        .orderBy('greenfield_comments.created_at', 'desc')
        .limit(DAILY_DIGEST_SECTION_LIMIT)
        .execute(),
      ownCommentIdSet.size === 0
        ? Promise.resolve([] as Array<{comment_id: string; post_id: string; author_actor_id: string; text: string; created_at: Date; parent_comment_id: string | null}>)
        : onOwnCommentsQuery()
            .orderBy('created_at', 'desc')
            .limit(DAILY_DIGEST_SECTION_LIMIT)
            .execute(),
    ])
    const byId = new Map<string, DailyDigestReply & {sortAt: Date}>()
    const handles = await this.handlesForActors([
      ...onOwnPosts.map(row => row.author_actor_id),
      ...onOwnComments.map(row => row.author_actor_id),
    ])
    for (const row of onOwnPosts) {
      byId.set(row.comment_id, {
        kind: 'reply',
        commentId: row.comment_id,
        postId: row.post_id,
        replyTo: 'post',
        authorHandle: handles.get(row.author_actor_id) ?? null,
        excerpt: excerptOf(row.text) ?? '',
        createdAt: row.created_at.toISOString(),
        sortAt: row.created_at,
      })
    }
    for (const row of onOwnComments) {
      if (!byId.has(row.comment_id)) {
        byId.set(row.comment_id, {
          kind: 'reply',
          commentId: row.comment_id,
          postId: row.post_id,
          replyTo: 'comment',
          authorHandle: handles.get(row.author_actor_id) ?? null,
          excerpt: excerptOf(row.text) ?? '',
          createdAt: row.created_at.toISOString(),
          sortAt: row.created_at,
        })
      }
    }
    return [...byId.values()]
      .sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime())
      .slice(0, DAILY_DIGEST_SECTION_LIMIT)
      .map(({sortAt: _sortAt, ...reply}) => reply)
  }

  private async listModuleUpdates(accountId: string, start: Date, end: Date): Promise<DailyDigestModuleUpdate[]> {
    // Direct read of the installation rows. InstallationService.listInstalled
    // is not used here on purpose: it runs an identity-migration
    // normalisation, which writes, and a digest must never write.
    const installed = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin(
        'greenfield_module_releases',
        'greenfield_module_releases.extension_version_id',
        'greenfield_extension_installations.extension_version_id',
      )
      .select([
        'greenfield_extension_installations.installation_id',
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_extension_installations.status', 'not in', [...NOT_INSTALLED_STATUSES])
      .orderBy('greenfield_module_releases.module_id')
      .execute()
    if (installed.length === 0) return []
    const updates: DailyDigestModuleUpdate[] = []
    for (const row of installed) {
      const canonicalId = resolveCanonicalModuleId(row.module_id)
      const releases = await this.db
        .selectFrom('greenfield_module_releases')
        .select(['release_id', 'version', 'release_channel', 'published_at'])
        .where('module_id', 'in', [...moduleIdFamily(canonicalId)])
        .where('release_state', '=', 'published')
        .where('published_at', '>=', start)
        .where('published_at', '<', end)
        .orderBy('published_at', 'desc')
        .execute()
      for (const release of releases) {
        if (!release.published_at) continue
        if (compareSemver(release.version, row.version) <= 0) continue
        updates.push({
          kind: 'moduleUpdate',
          moduleId: canonicalId,
          installationId: row.installation_id,
          installedVersion: row.version,
          version: release.version,
          releaseId: release.release_id,
          releaseChannel: release.release_channel,
          publishedAt: release.published_at.toISOString(),
        })
      }
    }
    return updates
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, DAILY_DIGEST_SECTION_LIMIT)
  }

  private async listMolibooEvents(accountId: string, start: Date, end: Date): Promise<DailyDigestMolibooEvent[]> {
    // Read-only: never ensureGenesisForAccount here — reading a digest
    // must not birth a companion for an account that has none yet.
    const instance = await this.db
      .selectFrom('greenfield_moliboo_genesis_instances')
      .select(['instance_id', 'registry_id', 'name', 'born_at', 'revealed_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!instance) return []
    const events: DailyDigestMolibooEvent[] = []
    const inWindow = (value: Date | null): value is Date => value !== null && value >= start && value < end
    if (inWindow(instance.born_at)) {
      events.push({
        kind: 'molibooEvent',
        type: 'born',
        registryId: instance.registry_id,
        companionName: instance.name,
        certificateRegistryId: null,
        signatureState: null,
        occurredAt: instance.born_at.toISOString(),
      })
    }
    if (inWindow(instance.revealed_at)) {
      events.push({
        kind: 'molibooEvent',
        type: 'revealed',
        registryId: instance.registry_id,
        companionName: instance.name,
        certificateRegistryId: null,
        signatureState: null,
        occurredAt: instance.revealed_at.toISOString(),
      })
    }
    const certificates = await this.db
      .selectFrom('greenfield_moliboo_genesis_certificates')
      .select(['registry_id', 'signature_state', 'issued_at'])
      .where('instance_id', '=', instance.instance_id)
      .where('issued_at', '>=', start)
      .where('issued_at', '<', end)
      .orderBy('issued_at', 'desc')
      .execute()
    for (const certificate of certificates) {
      events.push({
        kind: 'molibooEvent',
        type: 'certificateIssued',
        registryId: instance.registry_id,
        companionName: instance.name,
        certificateRegistryId: certificate.registry_id,
        signatureState: certificate.signature_state,
        occurredAt: certificate.issued_at.toISOString(),
      })
    }
    return events
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .slice(0, DAILY_DIGEST_SECTION_LIMIT)
  }
}
