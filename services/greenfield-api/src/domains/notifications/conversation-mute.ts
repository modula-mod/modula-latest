import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'

/**
 * Find 416 — mute this conversation, not the person.
 *
 * A conversation here is one post and its comments: posts are flat in this
 * schema, comment notifications already carry the post id, and a mention
 * inside a comment carries the comment id, which resolves back to its post.
 * Muting is per identity and private. The author is not muted, the post is
 * not hidden from a direct open, and nothing about the mute is shown to
 * anyone else.
 *
 * Enforcement is real, and bounded honestly:
 * - new social notifications for the post (reactions, comments, replies,
 *   reposts, quotes, mentions in the post or its comments) are suppressed
 *   in the worker before a row exists, so the push trigger that fires on a
 *   notification insert never sees them either;
 * - social notifications already in the list for that conversation are
 *   filtered out in SQL, so pages never shorten;
 * - mentions are included on purpose — that is the point of muting a
 *   conversation — but only the social category is ever touched, so a
 *   security or system notification about the same post always arrives;
 * - the on-demand daily digest (GET /v1/me/digest/daily) is filtered in
 *   SQL too. It is computed from mention and comment rows, not from
 *   notification rows, so suppressing notifications alone would have let
 *   a muted conversation straight back in with its excerpts. The digest
 *   is account-scoped while mutes are per identity, so it honours the
 *   union of the account's current identities' mutes: a conversation
 *   muted as one identity never resurfaces in the account's digest by
 *   switching to another. Per-identity notification lists stay separate.
 * Feeds and search are NOT filtered yet, and neither are the counts-only
 * morning/weekly emailed digests, and the API says so in every list
 * response instead of implying a cover that does not exist.
 *
 * Storage needs no migration: mutes live under one reserved key in the
 * existing per-account app-preferences JSONB, keyed by identity (actor)
 * id, so two identities on one account never share them. The settings-v2
 * preference patch preserves this reserved key. The worker keeps its own
 * small reader for the same key (services/greenfield-worker/src/
 * notifications/conversation-mute.ts); the stored shape is the contract.
 */
export const CONVERSATION_MUTES_PREFERENCE_KEY = 'mutedConversationsV1'
export const MAX_MUTED_CONVERSATIONS_PER_IDENTITY = 500

export const CONVERSATION_MUTE_ENFORCEMENT = {
  newSocialNotifications: true,
  notificationList: true,
  pushForSuppressedNotifications: true,
  mentionsInTheConversation: true,
  dailyDigest: true,
  morningAndWeeklyDigestCounts: false,
  securityAndSystemNotificationsHidden: false,
  feeds: false,
  search: false,
  directOpen: false,
  authorMuted: false,
} as const

export type MutedConversation = {postId: string; mutedAt: string}

function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), {code})
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/**
 * Parse one identity's stored mutes. Malformed or duplicated rows are
 * dropped rather than allowed to crash a notification list; the first
 * mute of a post wins, matching the idempotent write.
 */
export function parseMutedConversations(value: unknown): MutedConversation[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const mutes: MutedConversation[] = []
  for (const raw of value.slice(0, MAX_MUTED_CONVERSATIONS_PER_IDENTITY)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    if (
      typeof row.postId !== 'string' || !row.postId || row.postId.length > 128 ||
      typeof row.mutedAt !== 'string' || Number.isNaN(Date.parse(row.mutedAt)) ||
      seen.has(row.postId)
    ) continue
    seen.add(row.postId)
    mutes.push({postId: row.postId, mutedAt: row.mutedAt})
  }
  return mutes
}

export function mutedConversationsFromPreferences(preferences: unknown, actorId: string): MutedConversation[] {
  return parseMutedConversations(objectOrEmpty(objectOrEmpty(preferences)[CONVERSATION_MUTES_PREFERENCE_KEY])[actorId])
}

/**
 * The union of muted post ids across the given identities, for
 * account-scoped surfaces such as the daily digest. Callers pass the
 * account's current (not deleted) identity ids, so a mute left behind by
 * a deleted identity, which nobody could undo, hides nothing.
 */
export function mutedPostIdsAcrossIdentities(preferences: unknown, actorIds: string[]): string[] {
  const postIds = new Set<string>()
  for (const actorId of actorIds) {
    for (const mute of mutedConversationsFromPreferences(preferences, actorId)) postIds.add(mute.postId)
  }
  return [...postIds]
}

/** The actor's muted post ids, or [] when the actor or row is gone. */
export async function mutedPostIdsForActor(db: ModulaDb, actorId: string): Promise<string[]> {
  const actor = await db.selectFrom('actors').select('account_id')
    .where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
  if (!actor?.account_id) return []
  const row = await db.selectFrom('greenfield_account_app_preferences')
    .select('preferences').where('account_id', '=', actor.account_id).executeTakeFirst()
  return mutedConversationsFromPreferences(row?.preferences, actorId).map(mute => mute.postId)
}

export class ConversationMuteService {
  private readonly policies: GreenfieldPolicyEngine

  constructor(
    private readonly db: ModulaDb,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.policies = new GreenfieldPolicyEngine(db)
  }

  private async assertOwnIdentity(accountId: string, actorId: string): Promise<void> {
    const actor = await this.db.selectFrom('actors').select('id')
      .where('id', '=', actorId).where('account_id', '=', accountId).where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!actor) throw fail('FORBIDDEN', 'That identity is not on this account')
  }

  /**
   * The post must exist and be readable by this identity. Every failure is
   * the same NOT_FOUND, so muting never confirms a private, blocked,
   * hidden or deleted post exists. Your own post is allowed: muting a
   * conversation of yours that took off is the main use.
   */
  private async assertReadablePost(actorId: string, postId: string): Promise<void> {
    const post = await this.db.selectFrom('posts')
      .select(['id', 'author_actor_id', 'audience', 'community_moderation_state'])
      .where('id', '=', postId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!post || (post.community_moderation_state !== null && post.community_moderation_state !== 'visible')) {
      throw fail('NOT_FOUND', 'Post not found')
    }
    const decision = await this.policies.evaluateAndAudit({
      actorId,
      action: 'post.read',
      resource: {type: 'post', id: postId, ownerActorId: post.author_actor_id, visibility: post.audience},
    })
    if (!decision.allowed) throw fail('NOT_FOUND', 'Post not found')
  }

  async list(accountId: string, actorId: string) {
    await this.assertOwnIdentity(accountId, actorId)
    const row = await this.db.selectFrom('greenfield_account_app_preferences')
      .select('preferences').where('account_id', '=', accountId).executeTakeFirst()
    // Ids and times only: a post may have become private or been deleted
    // since it was muted, so this list never replays its text or author.
    // A client that wants the post fetches it through the ordinary post
    // route, which re-checks visibility.
    const items = mutedConversationsFromPreferences(row?.preferences, actorId)
      .sort((a, b) => b.mutedAt.localeCompare(a.mutedAt) || a.postId.localeCompare(b.postId))
    return {
      items,
      enforcement: CONVERSATION_MUTE_ENFORCEMENT,
      maxMutedConversationsPerIdentity: MAX_MUTED_CONVERSATIONS_PER_IDENTITY,
    }
  }

  /**
   * One locked read-modify-write of this identity's mute list. The row is
   * created empty first so two concurrent first writes serialise on the
   * row lock instead of racing an insert.
   */
  private async mutate<T>(accountId: string, actorId: string, change: (mutes: MutedConversation[]) => {mutes: MutedConversation[]; result: T}): Promise<T> {
    await this.assertOwnIdentity(accountId, actorId)
    return this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_account_app_preferences')
        .values({account_id: accountId, preferences: JSON.stringify({}) as any, version: 1, updated_at: this.now()})
        .onConflict(oc => oc.column('account_id').doNothing())
        .execute()
      const row = await trx.selectFrom('greenfield_account_app_preferences')
        .select('preferences').where('account_id', '=', accountId).forUpdate().executeTakeFirstOrThrow()
      const preferences = {...objectOrEmpty(row.preferences)}
      const byIdentity = {...objectOrEmpty(preferences[CONVERSATION_MUTES_PREFERENCE_KEY])}
      const {mutes, result} = change(parseMutedConversations(byIdentity[actorId]))
      if (mutes.length === 0) delete byIdentity[actorId]
      else byIdentity[actorId] = mutes
      if (Object.keys(byIdentity).length === 0) delete preferences[CONVERSATION_MUTES_PREFERENCE_KEY]
      else preferences[CONVERSATION_MUTES_PREFERENCE_KEY] = byIdentity
      await trx.updateTable('greenfield_account_app_preferences')
        .set({preferences: JSON.stringify(preferences) as any, version: sql`version + 1` as any, updated_at: this.now()})
        .where('account_id', '=', accountId).execute()
      return result
    })
  }

  /** Idempotent: muting a muted conversation returns the original mute. */
  async mute(accountId: string, actorId: string, postId: string): Promise<MutedConversation & {muted: true}> {
    await this.assertOwnIdentity(accountId, actorId)
    await this.assertReadablePost(actorId, postId)
    return this.mutate(accountId, actorId, mutes => {
      const existing = mutes.find(mute => mute.postId === postId)
      if (existing) return {mutes, result: {...existing, muted: true as const}}
      if (mutes.length >= MAX_MUTED_CONVERSATIONS_PER_IDENTITY) {
        throw fail('VALIDATION_FAILED', `At most ${MAX_MUTED_CONVERSATIONS_PER_IDENTITY} muted conversations per identity; unmute one first`)
      }
      const created = {postId, mutedAt: this.now().toISOString()}
      return {mutes: [...mutes, created], result: {...created, muted: true as const}}
    })
  }

  /**
   * Undo never re-checks the post: a conversation muted before the post
   * was deleted or made private must still be removable from the list.
   */
  async unmute(accountId: string, actorId: string, postId: string): Promise<{postId: string; muted: false}> {
    return this.mutate(accountId, actorId, mutes => {
      if (!mutes.some(mute => mute.postId === postId)) throw fail('NOT_FOUND', 'That conversation is not muted')
      return {mutes: mutes.filter(mute => mute.postId !== postId), result: {postId, muted: false as const}}
    })
  }
}
