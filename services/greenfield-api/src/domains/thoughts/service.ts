import {createHash, randomUUID} from 'node:crypto'

import {
  THOUGHT_AUDIENCES,
  THOUGHT_DEFAULT_DURATION_SECONDS,
  THOUGHT_DURATIONS_SECONDS,
  THOUGHT_EMOJI_MAX,
  THOUGHT_FEELING_IDS,
  THOUGHT_TEXT_MAX_GRAPHEMES,
  type ThoughtAudience,
  type ThoughtCapabilities,
  type ThoughtDto,
  type ThoughtFeelingId,
  type ThoughtGif,
  type ThoughtMessageContext,
  type ThoughtReactionDto,
  type ThoughtReplyResult,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'

import type {TeenSafetyConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldDomainEventRepository} from '../../events/domain-events.js'
import {AuditRepository} from '../audit/repository.js'
import {normalizeGiphyGif} from '../comments/media.js'
import {MessagingService, normalizeMessageText} from '../messaging/service.js'
import {OutboxRepository} from '../outbox/repository.js'
import {normalizeStoryEmoji} from '../stories/social.js'
import {TeenSafetyService} from '../teen-safety/service.js'

/**
 * Thoughts (provisional migration 188): one short-lived, text-first
 * thought per identity.
 *
 * Boundaries this domain keeps:
 *   - It is not Stories (no required image/video, no fixed 24 hours),
 *     not Focus/presence, and not a profile field. The only story code
 *     reused is the single-emoji grapheme validator; the close-friends
 *     table, blocks, follows and profile visibility are the real social
 *     relations, read directly.
 *   - Visibility is an intersection, evaluated in SQL so a rail page is
 *     a page of visible rows rather than a filtered remainder: blocks
 *     first (either direction), then the owner's profile visibility,
 *     then the thought audience. `private` is owner-only, `close` is
 *     the real close-friends list, and an expired, deleted or invisible
 *     thought is absent from lists and NOT_FOUND by id, so a guessed id
 *     never confirms that private content exists.
 *   - No music: there is no licensed catalogue behind the API, so the
 *     write shape has no music field and capabilities disable it.
 *   - GIFs go through the one shared GIPHY validator (comments/media)
 *     and are refused while the GIF proxy is unconfigured, matching the
 *     capability flag.
 *   - Replies are real direct messages through the messaging
 *     transaction primitives (the story-reply pattern): the same
 *     actor-pair lock, block and teen-messaging guards, idempotency
 *     ledger, and the encrypted-conversation plaintext refusal inside
 *     insertDirectMessageInTransaction. The thoughtContext event holds
 *     identifiers and times only, never a content snapshot.
 */

export const THOUGHT_ACTOR_IDS_MAX = 50
export const THOUGHT_RAIL_MAX = 50
export const THOUGHT_REACTIONS_MAX = 500

type Executor = ModulaDb | Transaction<Database>
type ErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'CAPABILITY_DISABLED'

function fail(code: ErrorCode, message: string, reason?: string): never {
  throw Object.assign(new Error(message), {code, ...(reason ? {details: {reason}} : {})})
}

type ThoughtRow = {
  thought_id: string
  owner_actor_id: string
  owner_account_id: string | null
  text: string | null
  feeling_id: string | null
  emojis: unknown
  gif: unknown | null
  audience: ThoughtAudience
  created_at: Date
  edited_at: Date | null
  expires_at: Date
  version: number
  profile_id: string
  handle: string
  display_name: string
  avatar_url: string | null
}

type ThoughtContent = {
  text: string | null
  feelingId: ThoughtFeelingId | null
  emojis: string[]
  gif: ThoughtGif | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
// Actor ids are prefixed (actor-<uuid>); same shape as close-friends.
const ACTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'})

function bodyObject(raw: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('VALIDATION_FAILED', `Invalid ${label}`)
  const body = raw as Record<string, unknown>
  const permitted = new Set(allowed)
  const unknown = Object.keys(body).filter(key => !permitted.has(key))
  if (unknown.length > 0) fail('VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`)
  return body
}

const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key)

/** Trimmed text of 1..60 graphemes; over the cap is refused, never cut. */
export function normalizeThoughtText(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'Thought text must be text')
  const text = value.trim()
  if (!text) fail('VALIDATION_FAILED', 'Thought text must not be empty')
  if ([...segmenter.segment(text)].length > THOUGHT_TEXT_MAX_GRAPHEMES) {
    fail('VALIDATION_FAILED', `Thought text is at most ${THOUGHT_TEXT_MAX_GRAPHEMES} characters`)
  }
  return text
}

export function normalizeThoughtFeeling(value: unknown): ThoughtFeelingId | null {
  if (value === null) return null
  if (typeof value !== 'string' || !(THOUGHT_FEELING_IDS as readonly string[]).includes(value)) {
    fail('VALIDATION_FAILED', 'Unknown feeling')
  }
  return value as ThoughtFeelingId
}

export function normalizeThoughtEmojis(value: unknown): string[] {
  if (value === null) return []
  if (!Array.isArray(value) || value.length > THOUGHT_EMOJI_MAX) {
    fail('VALIDATION_FAILED', `A thought carries at most ${THOUGHT_EMOJI_MAX} emojis`)
  }
  const emojis = value.map(entry => {
    try {
      return normalizeStoryEmoji(entry)
    } catch {
      return fail('VALIDATION_FAILED', 'Each thought emoji must be a single emoji')
    }
  })
  if (new Set(emojis).size !== emojis.length) fail('VALIDATION_FAILED', 'Thought emojis must be distinct')
  return emojis
}

function normalizeAudience(value: unknown): ThoughtAudience {
  if (typeof value !== 'string' || !(THOUGHT_AUDIENCES as readonly string[]).includes(value)) {
    fail('VALIDATION_FAILED', 'A thought audience is required')
  }
  return value as ThoughtAudience
}

function normalizeDuration(value: unknown): number {
  if (typeof value !== 'number' || !(THOUGHT_DURATIONS_SECONDS as readonly number[]).includes(value)) {
    fail('VALIDATION_FAILED', 'Unsupported thought duration')
  }
  return value
}

function assertContent(content: ThoughtContent): void {
  if (!content.text && !content.feelingId && content.emojis.length === 0 && !content.gif) {
    fail('VALIDATION_FAILED', 'A thought needs text, a feeling, an emoji or a GIF')
  }
}

function storedEmojis(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function storedGif(value: unknown): ThoughtGif | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const gif = value as Record<string, unknown>
  if (gif.provider !== 'giphy' || typeof gif.id !== 'string' || typeof gif.url !== 'string') return null
  return {
    provider: 'giphy',
    id: gif.id,
    url: gif.url,
    previewUrl: typeof gif.previewUrl === 'string' ? gif.previewUrl : null,
    width: typeof gif.width === 'number' ? gif.width : null,
    height: typeof gif.height === 'number' ? gif.height : null,
    title: typeof gif.title === 'string' ? gif.title : null,
  }
}

function parseStoredReply(value: unknown): Omit<ThoughtReplyResult, 'created'> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const stored = value as Record<string, unknown>
  if (
    typeof stored.conversationId !== 'string' ||
    typeof stored.messageId !== 'string' ||
    typeof stored.conversationCreated !== 'boolean'
  ) return null
  return {
    conversationId: stored.conversationId,
    messageId: stored.messageId,
    conversationCreated: stored.conversationCreated,
  }
}

export class ThoughtService {
  private readonly teenSafety: TeenSafetyService
  private readonly messaging: MessagingService

  constructor(
    private readonly db: ModulaDb,
    private readonly options: {teenSafety: TeenSafetyConfig; gifConfigured: () => boolean},
  ) {
    this.teenSafety = new TeenSafetyService(db, options.teenSafety)
    this.messaging = new MessagingService(db, {teenSafety: options.teenSafety})
  }

  capabilities(): ThoughtCapabilities {
    return {
      version: 1,
      enabled: true,
      textMaxGraphemes: THOUGHT_TEXT_MAX_GRAPHEMES,
      emojiMax: THOUGHT_EMOJI_MAX,
      durationsSeconds: [...THOUGHT_DURATIONS_SECONDS],
      defaultDurationSeconds: THOUGHT_DEFAULT_DURATION_SECONDS,
      audiences: [...THOUGHT_AUDIENCES],
      feelingIds: [...THOUGHT_FEELING_IDS],
      gif: {enabled: this.options.gifConfigured(), provider: 'giphy'},
      reactions: {enabled: true},
      replies: {enabled: true},
      music: {enabled: false},
    }
  }

  // ---- shared query shape ---------------------------------------------------

  private liveThoughts(db: Executor, now: Date) {
    return db
      .selectFrom('greenfield_thoughts as t')
      .innerJoin('actors as a', 'a.id', 't.owner_actor_id')
      .innerJoin('profiles as p', 'p.actor_id', 't.owner_actor_id')
      .select([
        't.thought_id',
        't.owner_actor_id',
        'a.account_id as owner_account_id',
        't.text',
        't.feeling_id',
        't.emojis',
        't.gif',
        't.audience',
        't.created_at',
        't.edited_at',
        't.expires_at',
        't.version',
        'p.id as profile_id',
        'p.handle',
        'p.display_name',
        'p.avatar_url',
      ])
      .where('t.deleted_at', 'is', null)
      .where('t.expires_at', '>', now)
      .where('a.deleted_at', 'is', null)
      .where('p.deleted_at', 'is', null)
  }

  /**
   * Thought audience intersected with profile visibility, blocks first.
   * The profile half mirrors ProfileRepository.canView (public, or
   * followers/teams for a follower, private for nobody else); the
   * audience half mirrors the story group rule plus owner-only private.
   * The owner always sees their own thought.
   */
  private visibleTo(viewerActorId: string | null) {
    if (!viewerActorId) {
      return sql<boolean>`(t.audience = 'public' and p.visibility = 'public')`
    }
    const viewer = viewerActorId
    return sql<boolean>`(
      t.owner_actor_id = ${viewer}
      or (
        not exists (
          select 1 from blocks b
          where b.deleted_at is null
            and ((b.blocker_actor_id = ${viewer} and b.blocked_actor_id = t.owner_actor_id)
              or (b.blocker_actor_id = t.owner_actor_id and b.blocked_actor_id = ${viewer})))
        and (
          p.visibility = 'public'
          or (p.visibility in ('followers', 'teams') and exists (
            select 1 from follows f
            where f.follower_actor_id = ${viewer}
              and f.followed_actor_id = t.owner_actor_id
              and f.deleted_at is null)))
        and (
          t.audience = 'public'
          or (t.audience = 'followers' and exists (
            select 1 from follows f
            where f.follower_actor_id = ${viewer}
              and f.followed_actor_id = t.owner_actor_id
              and f.deleted_at is null))
          or (t.audience = 'close' and exists (
            select 1 from greenfield_close_friends cf
            where cf.owner_actor_id = t.owner_actor_id
              and cf.friend_actor_id = ${viewer}
              and cf.deleted_at is null)))
      )
    )`
  }

  /**
   * Reactions an owner may see: the reactor profile still exists and
   * neither side blocks the other. The count, the summary and the list
   * all start here so their definitions cannot drift apart; only the
   * returned list items are capped.
   */
  private ownerVisibleReactions(db: Executor, ownerActorId: string) {
    return db.selectFrom('greenfield_thought_reactions as r')
      .innerJoin('profiles as p', 'p.actor_id', 'r.actor_id')
      .where('p.deleted_at', 'is', null)
      .where(sql<boolean>`not exists (
        select 1 from blocks b
        where b.deleted_at is null
          and ((b.blocker_actor_id = ${ownerActorId} and b.blocked_actor_id = r.actor_id)
            or (b.blocker_actor_id = r.actor_id and b.blocked_actor_id = ${ownerActorId})))`)
  }

  private async present(db: Executor, rows: ThoughtRow[], viewerActorId: string | null): Promise<ThoughtDto[]> {
    if (rows.length === 0) return []
    const thoughtIds = rows.map(row => row.thought_id)
    const viewerReactions = new Map<string, string>()
    if (viewerActorId) {
      const mine = await db.selectFrom('greenfield_thought_reactions')
        .select(['thought_id', 'emoji'])
        .where('actor_id', '=', viewerActorId)
        .where('thought_id', 'in', thoughtIds)
        .execute()
      for (const row of mine) viewerReactions.set(row.thought_id, row.emoji)
    }
    // Totals are owner-only and use the owner reaction list definition
    // (live reactor profile, no blocked pair). The list items are
    // capped, so this total can exceed the number of items returned.
    const counts = new Map<string, number>()
    const ownedIds = rows.filter(row => row.owner_actor_id === viewerActorId).map(row => row.thought_id)
    if (viewerActorId && ownedIds.length > 0) {
      const counted = await this.ownerVisibleReactions(db, viewerActorId)
        .select(['r.thought_id', eb => eb.fn.countAll<number>().as('count')])
        .where('r.thought_id', 'in', ownedIds)
        .groupBy('r.thought_id')
        .execute()
      for (const row of counted) counts.set(row.thought_id, Number(row.count))
    }
    return rows.map(row => {
      const isOwner = row.owner_actor_id === viewerActorId
      return {
        thoughtId: row.thought_id,
        owner: {
          actorId: row.owner_actor_id,
          profileId: row.profile_id,
          handle: row.handle,
          displayName: row.display_name,
          avatarUrl: row.avatar_url,
        },
        text: row.text,
        feelingId: (row.feeling_id as ThoughtFeelingId | null) ?? null,
        emojis: storedEmojis(row.emojis),
        gif: storedGif(row.gif),
        audience: row.audience,
        createdAt: row.created_at.toISOString(),
        editedAt: row.edited_at ? row.edited_at.toISOString() : null,
        expiresAt: row.expires_at.toISOString(),
        version: row.version,
        isOwner,
        viewerReaction: viewerReactions.get(row.thought_id) ?? null,
        reactionCount: isOwner ? (counts.get(row.thought_id) ?? 0) : null,
      }
    })
  }

  private normalizeGif(value: unknown): ThoughtGif | null {
    if (value === null) return null
    const gif = bodyObject(value, ['provider', 'id', 'url', 'previewUrl', 'width', 'height', 'title'], 'GIF')
    if (!this.options.gifConfigured()) fail('CAPABILITY_DISABLED', 'GIF search is not configured')
    return normalizeGiphyGif(gif)
  }

  private async assertOwnerProfile(db: Executor, actorId: string): Promise<void> {
    const profile = await db.selectFrom('profiles')
      .select('id')
      .where('actor_id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!profile) fail('NOT_FOUND', 'Profile not found')
  }

  private async ownThought(actorId: string, now: Date): Promise<ThoughtDto | null> {
    const row = await this.liveThoughts(this.db, now)
      .where('t.owner_actor_id', '=', actorId)
      .executeTakeFirst()
    if (!row) return null
    return (await this.present(this.db, [row], actorId))[0] ?? null
  }

  private async thoughtById(db: Executor, thoughtId: string, viewerActorId: string, now: Date): Promise<ThoughtDto | null> {
    const row = await this.liveThoughts(db, now).where('t.thought_id', '=', thoughtId).executeTakeFirst()
    if (!row) return null
    return (await this.present(db, [row], viewerActorId))[0] ?? null
  }

  // ---- reads ------------------------------------------------------------------

  async getMine(actorId: string): Promise<{thought: ThoughtDto | null}> {
    return {thought: await this.ownThought(actorId, new Date())}
  }

  /** Visible live thoughts for up to 50 actors; invisible ones are absent. */
  async listForActors(viewerActorId: string | null, actorIdsRaw: unknown): Promise<{items: ThoughtDto[]}> {
    if (typeof actorIdsRaw !== 'string' || !actorIdsRaw.trim()) {
      fail('VALIDATION_FAILED', 'actorIds is required')
    }
    const requested = actorIdsRaw.split(',').map(entry => entry.trim())
    if (requested.length > THOUGHT_ACTOR_IDS_MAX || requested.some(entry => !ACTOR_ID.test(entry))) {
      fail('VALIDATION_FAILED', `actorIds accepts at most ${THOUGHT_ACTOR_IDS_MAX} actor ids`)
    }
    const actorIds = [...new Set(requested)]
    const rows = await this.liveThoughts(this.db, new Date())
      .where('t.owner_actor_id', 'in', actorIds)
      .where(this.visibleTo(viewerActorId))
      .execute()
    const items = await this.present(this.db, rows, viewerActorId)
    // The caller's requested order, so a client can zip thoughts back
    // onto the identities it asked about.
    const order = new Map(actorIds.map((actorId, index) => [actorId, index]))
    items.sort((a, b) => (order.get(a.owner.actorId) ?? 0) - (order.get(b.owner.actorId) ?? 0))
    return {items}
  }

  /** Own plus followed identities, visible only, newest first. */
  async rail(actorId: string, limitRaw: unknown): Promise<{items: ThoughtDto[]}> {
    let limit = THOUGHT_RAIL_MAX
    if (limitRaw !== undefined) {
      if (typeof limitRaw !== 'string' || !/^\d+$/.test(limitRaw)) fail('VALIDATION_FAILED', 'Invalid limit')
      limit = Number(limitRaw)
      if (limit < 1) fail('VALIDATION_FAILED', 'Invalid limit')
      limit = Math.min(limit, THOUGHT_RAIL_MAX)
    }
    const rows = await this.liveThoughts(this.db, new Date())
      .where(sql<boolean>`(
        t.owner_actor_id = ${actorId}
        or exists (
          select 1 from follows f
          where f.follower_actor_id = ${actorId}
            and f.followed_actor_id = t.owner_actor_id
            and f.deleted_at is null))`)
      .where(this.visibleTo(actorId))
      .orderBy('t.created_at', 'desc')
      .orderBy('t.thought_id', 'desc')
      .limit(limit)
      .execute()
    return {items: await this.present(this.db, rows, actorId)}
  }

  // ---- writes -----------------------------------------------------------------

  /**
   * Create or replace. The old row (live or merely expired) is
   * soft-deleted and the new row inserted in one transaction under the
   * owner's advisory lock, so the partial unique index is never raced
   * and reactions on the old thought id do not carry over.
   */
  async put(actorId: string, raw: unknown, requestId: string): Promise<{thought: ThoughtDto}> {
    const body = bodyObject(raw, ['text', 'feelingId', 'emojis', 'gif', 'audience', 'durationSeconds'], 'thought')
    const content: ThoughtContent = {
      text: has(body, 'text') ? normalizeThoughtText(body.text) : null,
      feelingId: has(body, 'feelingId') ? normalizeThoughtFeeling(body.feelingId) : null,
      emojis: has(body, 'emojis') ? normalizeThoughtEmojis(body.emojis) : [],
      gif: has(body, 'gif') ? this.normalizeGif(body.gif) : null,
    }
    assertContent(content)
    const audience = normalizeAudience(body.audience)
    const durationSeconds = has(body, 'durationSeconds')
      ? normalizeDuration(body.durationSeconds)
      : THOUGHT_DEFAULT_DURATION_SECONDS
    const thoughtId = randomUUID()
    const now = new Date()
    const thought = await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`thought:${actorId}`}, 0))`.execute(trx)
      await this.assertOwnerProfile(trx, actorId)
      // A teen who may not hold a public profile may not publish a
      // public thought either; the guard runs on this transaction.
      if (audience === 'public') await this.teenSafety.assertPublicVisibilityAllowed(actorId, now, trx)
      await trx.updateTable('greenfield_thoughts')
        .set({deleted_at: now, updated_at: now})
        .where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null)
        .execute()
      await trx.insertInto('greenfield_thoughts').values({
        thought_id: thoughtId,
        owner_actor_id: actorId,
        text: content.text,
        feeling_id: content.feelingId,
        emojis: sql<unknown>`${JSON.stringify(content.emojis)}::jsonb`,
        gif: content.gif ? sql<unknown>`${JSON.stringify(content.gif)}::jsonb` : null,
        audience,
        created_at: now,
        updated_at: now,
        edited_at: null,
        expires_at: new Date(now.getTime() + durationSeconds * 1000),
        deleted_at: null,
        version: 1,
      }).execute()
      await new AuditRepository(trx).append(
        'thought.created',
        {audience, durationSeconds, hasGif: Boolean(content.gif), emojiCount: content.emojis.length},
        {type: 'thought', id: thoughtId, actorId},
        {requestId},
      )
      // Presented inside the transaction, so a concurrent replace that
      // serialises after this one cannot turn this save into an error.
      const saved = await this.thoughtById(trx, thoughtId, actorId, now)
      if (!saved) fail('NOT_FOUND', 'Thought not found')
      return saved
    })
    return {thought}
  }

  /**
   * Edit in place: id and reactions are preserved, an explicit null
   * clears a content field, expiry moves only when a duration is sent
   * (from now), and a stale expectedVersion conflicts.
   */
  async patch(actorId: string, raw: unknown, requestId: string): Promise<{thought: ThoughtDto}> {
    const body = bodyObject(
      raw,
      ['thoughtId', 'expectedVersion', 'text', 'feelingId', 'emojis', 'gif', 'audience', 'durationSeconds'],
      'thought edit',
    )
    if (typeof body.thoughtId !== 'string' || !UUID.test(body.thoughtId)) {
      fail('VALIDATION_FAILED', 'A thought id is required')
    }
    if (typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) {
      fail('VALIDATION_FAILED', 'An expected version is required')
    }
    const mutable = ['text', 'feelingId', 'emojis', 'gif', 'audience', 'durationSeconds']
    if (!mutable.some(key => has(body, key))) fail('VALIDATION_FAILED', 'Nothing to change')
    const thoughtId = body.thoughtId
    const expectedVersion = body.expectedVersion
    const now = new Date()
    const thought = await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`thought:${actorId}`}, 0))`.execute(trx)
      const current = await trx.selectFrom('greenfield_thoughts')
        .selectAll()
        .where('thought_id', '=', thoughtId)
        .where('owner_actor_id', '=', actorId)
        .forUpdate()
        .executeTakeFirst()
      // Someone else's, deleted and expired thoughts are all simply gone.
      if (!current || current.deleted_at || current.expires_at <= now) fail('NOT_FOUND', 'Thought not found')
      if (current.version !== expectedVersion) fail('CONFLICT', 'Thought version conflict', 'stale-version')
      const content: ThoughtContent = {
        text: has(body, 'text') ? normalizeThoughtText(body.text) : current.text,
        feelingId: has(body, 'feelingId')
          ? normalizeThoughtFeeling(body.feelingId)
          : ((current.feeling_id as ThoughtFeelingId | null) ?? null),
        emojis: has(body, 'emojis') ? normalizeThoughtEmojis(body.emojis) : storedEmojis(current.emojis),
        gif: has(body, 'gif') ? this.normalizeGif(body.gif) : storedGif(current.gif),
      }
      assertContent(content)
      const audience = has(body, 'audience') ? normalizeAudience(body.audience) : current.audience
      if (audience === 'public') {
        await this.teenSafety.assertPublicVisibilityAllowed(actorId, now, trx)
      }
      await trx.updateTable('greenfield_thoughts').set({
        text: content.text,
        feeling_id: content.feelingId,
        emojis: sql<unknown>`${JSON.stringify(content.emojis)}::jsonb`,
        gif: content.gif ? sql<unknown>`${JSON.stringify(content.gif)}::jsonb` : null,
        audience,
        ...(has(body, 'durationSeconds')
          ? {expires_at: new Date(now.getTime() + normalizeDuration(body.durationSeconds) * 1000)}
          : {}),
        edited_at: now,
        updated_at: now,
        version: current.version + 1,
      }).where('thought_id', '=', thoughtId).where('version', '=', expectedVersion).execute()
      await new AuditRepository(trx).append(
        'thought.updated',
        {audience, version: current.version + 1},
        {type: 'thought', id: thoughtId, actorId},
        {requestId},
      )
      const saved = await this.thoughtById(trx, thoughtId, actorId, now)
      if (!saved) fail('NOT_FOUND', 'Thought not found')
      return saved
    })
    return {thought}
  }

  /** Idempotent: deleting nothing, or an already expired thought, is ok. */
  async remove(actorId: string, requestId: string): Promise<{ok: true}> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`thought:${actorId}`}, 0))`.execute(trx)
      const removed = await trx.updateTable('greenfield_thoughts')
        .set({deleted_at: now, updated_at: now})
        .where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null)
        .returning('thought_id')
        .execute()
      for (const row of removed) {
        await new AuditRepository(trx).append(
          'thought.deleted',
          {},
          {type: 'thought', id: row.thought_id, actorId},
          {requestId},
        )
      }
    })
    return {ok: true}
  }

  // ---- reactions ----------------------------------------------------------------

  /**
   * A live thought the caller can see, with its row locked so a
   * concurrent replace, edit or delete serialises against this write.
   */
  private async visibleThoughtForUpdate(
    trx: Transaction<Database>,
    viewerActorId: string,
    thoughtId: string,
    now: Date,
  ): Promise<ThoughtRow> {
    if (!UUID.test(thoughtId)) fail('NOT_FOUND', 'Thought not found')
    const locked = await trx.selectFrom('greenfield_thoughts')
      .select('thought_id')
      .where('thought_id', '=', thoughtId)
      .forUpdate()
      .executeTakeFirst()
    if (!locked) fail('NOT_FOUND', 'Thought not found')
    const row = await this.liveThoughts(trx, now)
      .where('t.thought_id', '=', thoughtId)
      .where(this.visibleTo(viewerActorId))
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Thought not found')
    return row
  }

  async react(actorId: string, thoughtId: string, raw: unknown, requestId: string) {
    const body = bodyObject(raw, ['emoji'], 'thought reaction')
    const emoji = normalizeStoryEmoji(body.emoji)
    const now = new Date()
    const changed = await this.db.transaction().execute(async trx => {
      const thought = await this.visibleThoughtForUpdate(trx, actorId, thoughtId, now)
      if (thought.owner_actor_id === actorId) {
        fail('VALIDATION_FAILED', 'You cannot react to your own thought', 'own-thought')
      }
      const previous = await trx.selectFrom('greenfield_thought_reactions')
        .select('emoji')
        .where('thought_id', '=', thoughtId)
        .where('actor_id', '=', actorId)
        .forUpdate()
        .executeTakeFirst()
      if (previous?.emoji === emoji) return false
      await trx.insertInto('greenfield_thought_reactions')
        .values({thought_id: thoughtId, actor_id: actorId, emoji, created_at: now, updated_at: now})
        .onConflict(oc => oc.columns(['thought_id', 'actor_id']).doUpdateSet({emoji, updated_at: now}))
        .execute()
      if (!previous) {
        await new OutboxRepository(trx).enqueue(trx, {
          eventType: 'notification.create',
          aggregateType: 'thought',
          aggregateId: thoughtId,
          payload: {
            type: 'like',
            actorId,
            recipientActorId: thought.owner_actor_id,
            resourceType: 'thought',
            resourceId: thoughtId,
            dedupeKey: `thought-reaction:${thoughtId}:${actorId}`,
            deliveryMode: 'idempotent',
            body: 'reacted to your thought',
            requestId,
          },
        })
      }
      return true
    })
    return {thoughtId, emoji, changed, reactedAt: now.toISOString()}
  }

  /**
   * Idempotent removal of the caller's own reaction row only. There is
   * deliberately no thought lookup: an expired, deleted, invisible,
   * unknown or malformed id all answer the same shape, and removed is
   * true only when the caller's own reaction row existed, which the
   * caller already knew from having reacted. Nothing about the
   * thought itself is confirmed.
   */
  async removeReaction(actorId: string, thoughtId: string) {
    if (!UUID.test(thoughtId)) return {thoughtId, removed: false}
    const result = await this.db.deleteFrom('greenfield_thought_reactions')
      .where('thought_id', '=', thoughtId)
      .where('actor_id', '=', actorId)
      .executeTakeFirst()
    return {thoughtId, removed: Number(result.numDeletedRows) > 0}
  }

  /** Owner-only reactions, newest first. Blocked pairs are omitted. */
  async listReactions(actorId: string, thoughtId: string) {
    if (!UUID.test(thoughtId)) fail('NOT_FOUND', 'Thought not found')
    const thought = await this.liveThoughts(this.db, new Date())
      .where('t.thought_id', '=', thoughtId)
      .executeTakeFirst()
    // Never confirm that someone else's thought exists.
    if (!thought || thought.owner_actor_id !== actorId) fail('NOT_FOUND', 'Thought not found')
    const rows = await this.ownerVisibleReactions(this.db, actorId)
      .select(['r.actor_id', 'r.emoji', 'r.updated_at', 'p.id as profile_id', 'p.handle', 'p.display_name', 'p.avatar_url'])
      .where('r.thought_id', '=', thoughtId)
      .orderBy('r.updated_at', 'desc')
      .orderBy('r.actor_id', 'desc')
      .limit(THOUGHT_REACTIONS_MAX)
      .execute()
    // The summary aggregates every owner-visible reaction, not just the
    // capped items above, so it stays honest past the list cap.
    const summarised = await this.ownerVisibleReactions(this.db, actorId)
      .select(['r.emoji', eb => eb.fn.countAll<number>().as('count')])
      .where('r.thought_id', '=', thoughtId)
      .groupBy('r.emoji')
      .execute()
    const items: ThoughtReactionDto[] = rows.map(row => ({
      actorId: row.actor_id,
      profileId: row.profile_id,
      handle: row.handle,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      emoji: row.emoji,
      reactedAt: row.updated_at.toISOString(),
    }))
    return {
      items,
      summary: summarised
        .map(row => ({emoji: row.emoji, count: Number(row.count)}))
        .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji)),
    }
  }

  // ---- replies --------------------------------------------------------------------

  /**
   * A real direct message to the thought's owner, following the
   * story-reply transaction exactly: idempotency ledger first, the
   * thought row locked and re-checked visible, the canonical direct
   * conversation ensured under the actor-pair lock (blocks and teen
   * messaging rules inside), then the message inserted through the
   * primitive that refuses plaintext into an encrypted conversation.
   * A declined request is refused rather than silently delivered.
   */
  async reply(actorId: string, thoughtId: string, raw: unknown, requestId: string): Promise<ThoughtReplyResult> {
    if (!UUID.test(thoughtId)) fail('NOT_FOUND', 'Thought not found')
    const body = bodyObject(raw, ['text', 'idempotencyKey'], 'thought reply')
    const text = normalizeMessageText(body.text)
    if (typeof body.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{8,200}$/.test(body.idempotencyKey)) {
      fail('VALIDATION_FAILED', 'Thought reply idempotency key is required')
    }
    const ledgerKey = `thought-reply:${body.idempotencyKey}`
    const requestHash = createHash('sha256').update(JSON.stringify({thoughtId, text})).digest('hex')

    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actorId}:${ledgerKey}`}, 0))`.execute(trx)
      const previous = await trx.selectFrom('idempotency_keys')
        .select(['request_hash', 'response_status', 'response_body'])
        .where('actor_id', '=', actorId)
        .where('key', '=', ledgerKey)
        .executeTakeFirst()
      if (previous) {
        if (previous.request_hash !== requestHash) {
          fail('CONFLICT', 'Thought reply idempotency key was reused with a different request')
        }
        const replay = parseStoredReply(previous.response_body)
        if (previous.response_status === null || !replay) fail('CONFLICT', 'Thought reply retry is still in progress')
        return {...replay, created: false}
      }

      const now = new Date()
      const reservationId = `thought-reply-idempotency:${randomUUID()}`
      await trx.insertInto('idempotency_keys').values({
        id: reservationId,
        actor_id: actorId,
        key: ledgerKey,
        request_hash: requestHash,
        response_status: null,
        response_body: null,
        created_at: now,
        updated_at: now,
        expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      }).execute()

      const thought = await this.visibleThoughtForUpdate(trx, actorId, thoughtId, now)
      if (thought.owner_actor_id === actorId) {
        fail('VALIDATION_FAILED', 'You cannot reply to your own thought', 'own-thought')
      }

      const direct = await this.messaging.ensureDirectConversationInTransaction(
        trx,
        actorId,
        thought.owner_actor_id,
      )
      if (direct.recipientState === 'declined') fail('FORBIDDEN', 'You cannot message this account')
      const message = await this.messaging.insertDirectMessageInTransaction(
        trx,
        direct.conversationId,
        actorId,
        text,
        randomUUID(),
        now,
      )
      const thoughtContext: ThoughtMessageContext = {
        type: 'thought',
        thoughtId: thought.thought_id,
        ownerActorId: thought.owner_actor_id,
        createdAt: thought.created_at.toISOString(),
        expiresAt: thought.expires_at.toISOString(),
      }
      await new GreenfieldDomainEventRepository(trx).append({
        eventType: 'message.thought-replied',
        aggregateType: 'conversation-message',
        aggregateId: message.messageId,
        accountId: thought.owner_account_id,
        actorId,
        requestId,
        correlationId: requestId,
        idempotencyKey: ledgerKey,
        visibility: 'actor',
        classification: 'private',
        payload: {
          conversationId: direct.conversationId,
          messageId: message.messageId,
          recipientActorId: thought.owner_actor_id,
          thoughtContext,
        },
      })
      await new OutboxRepository(trx).enqueue(trx, {
        eventType: 'notification.create',
        aggregateType: 'conversation-message',
        aggregateId: message.messageId,
        payload: {
          type: 'reply',
          actorId,
          recipientActorId: thought.owner_actor_id,
          resourceType: 'conversation',
          resourceId: direct.conversationId,
          dedupeKey: `thought-reply:${message.messageId}`,
          deliveryMode: 'idempotent',
          body: 'replied to your thought',
        },
      })

      const stored = {
        conversationId: direct.conversationId,
        messageId: message.messageId,
        conversationCreated: direct.created,
      }
      await trx.updateTable('idempotency_keys')
        .set({response_status: 201, response_body: stored, updated_at: now})
        .where('id', '=', reservationId)
        .execute()
      return {...stored, created: true}
    })
  }
}
