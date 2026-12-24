import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  LiveCapabilitiesDto,
  LiveChatMessageDto,
  LiveHostDto,
  LiveModeratorDto,
  LiveReactionTotalDto,
  LiveStreamDto,
  LiveTokenDto,
  LiveViewerDto,
} from '@modula/api-contracts'
import type {LiveConfig} from '../../config/env.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database, LiveChatMode, LiveStreamStatus} from '../../database/types.js'
import {uuidv7} from '../calls/policy.js'
import {ModerationRepository} from '../moderation/repository.js'
import {OutboxRepository} from '../outbox/repository.js'
import {
  LIVE_CHAT_MAX_LENGTH,
  LIVE_CHAT_MIN_INTERVAL_MS,
  LIVE_CHAT_MIN_LENGTH,
  LIVE_CHAT_RETENTION_AFTER_END_MS,
  LIVE_CHAT_SLOW_MODE_MS,
  LIVE_CREATE_PER_DAY,
  LIVE_CREATE_PER_HOUR,
  LIVE_GOLIVE_PER_DAY,
  LIVE_GOLIVE_PER_HOUR,
  LIVE_HEARTBEAT_MIN_INTERVAL_MS,
  LIVE_KEYWORD_FILTERS_MAX,
  LIVE_KEYWORD_MAX_LENGTH,
  LIVE_MAX_COHOSTS,
  LIVE_MUTE_DEFAULT_MINUTES,
  LIVE_MUTE_MAX_MINUTES,
  LIVE_REACTION_BURST_WINDOW_MS,
  LIVE_REACTION_EMOJIS,
  LIVE_REACTION_MIN_INTERVAL_MS,
  LIVE_SCHEDULE_MAX_LEAD_MS,
  LIVE_SCHEDULE_MIN_LEAD_MS,
  LIVE_TITLE_MAX_LENGTH,
  LIVE_TITLE_MIN_LENGTH,
  LIVE_TOKEN_TTL_MS,
  LIVE_VIEWERS_SAMPLE,
  LIVE_VIEWER_STALE_MS,
  canLiveTransition,
  isAdult,
  isAllowedReaction,
  matchesKeywordFilter,
  mayChatInMode,
  parseBirthdate,
  roomNameFor,
  utcDateFromDbDate,
} from './policy.js'
import {mintLiveKitToken} from './livekit.js'

type Trx = Transaction<Database>
type StreamRow = Database['live_streams']

/** Error codes are the frozen v1 set; the live-specific meaning travels in `reason`. */
export type LiveErrorReason =
  | 'LIVE_UNAVAILABLE'
  | 'LIVE_NOT_FOUND'
  | 'LIVE_ALREADY_ACTIVE'
  | 'LIVE_ALREADY_TERMINAL'
  | 'LIVE_INVALID_STATE'
  | 'LIVE_UNDERAGE'
  | 'LIVE_MIN_FOLLOWERS'
  | 'LIVE_AGE_DECLARATION_REQUIRED'
  | 'LIVE_AGE_DECLARATION_EXISTS'
  | 'LIVE_AGE_DECLARATION_INVALID'
  | 'LIVE_CHAT_FORBIDDEN'
  | 'LIVE_CHAT_OFF'
  | 'LIVE_CHAT_SLOW_MODE'
  | 'LIVE_CHAT_EXPIRED'
  | 'LIVE_RATE_LIMITED'
  | 'LIVE_VIEWER_BANNED'
  | 'LIVE_VIEWER_LIMIT'
  | 'LIVE_INVALID_EMOJI'
  | 'RATE_LIMITED'

export class LiveError extends Error {
  constructor(
    readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'RATE_LIMITED' | 'CAPABILITY_UNAVAILABLE' | 'SERVER_ERROR',
    message: string,
    readonly reason?: LiveErrorReason,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

// NOTE: these are function declarations, not const arrows, on purpose.
// Under TypeScript 6 a const-arrow `never` function does NOT narrow the
// caller after a guard (`if (!x) fail(...)` leaves `x` un-narrowed);
// a declaration does. The calls service works around it with `!` after
// every guard; live relies on narrowing instead.
function fail(...args: ConstructorParameters<typeof LiveError>): never { throw new LiveError(...args) }
/** A missing or foreign stream reads as 404, never 403 — a stream id must not leak existence. */
function hidden(): never { fail('NOT_FOUND', 'Live stream not found') }
function unavailable(): never { fail('CAPABILITY_UNAVAILABLE', 'Live streaming is not available', 'LIVE_UNAVAILABLE') }

export type LiveActor = {actorId: string; sessionId: string; accountId: string}

type HostRow = {actor_id: string; handle: string; display_name: string; avatar_url: string | null}

function hostDto(row: HostRow): LiveHostDto {
  return {actorId: row.actor_id, handle: row.handle, displayName: row.display_name, avatarUrl: row.avatar_url}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredObject(body: unknown, what: string): Record<string, unknown> {
  if (!isRecord(body)) fail('VALIDATION_FAILED', `${what} must be an object`)
  return body
}

function optionalText(value: unknown, maxLength: number, what: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > maxLength) fail('VALIDATION_FAILED', `${what} must be a string of at most ${maxLength} characters`)
  return value
}

/** Opaque cursor: base64url JSON {v:1, k: sort key, id: last id}. */
function encodeCursor(key: string | number | null, id: string): string {
  return Buffer.from(JSON.stringify({v: 1, k: key, id}), 'utf8').toString('base64url')
}

function decodeCursor(raw: string | null | undefined): {k: string | number | null; id: string} | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {v?: number; k?: unknown; id?: unknown}
    if (parsed.v !== 1 || typeof parsed.id !== 'string') return null
    if (parsed.k !== null && typeof parsed.k !== 'string' && typeof parsed.k !== 'number') return null
    return {k: (parsed.k ?? null) as string | number | null, id: parsed.id}
  } catch {
    return null
  }
}

function invalidCursor(): never {
  return fail('VALIDATION_FAILED', 'Invalid cursor')
}

/**
 * LiveService: the live state machine + authorisation + chat, not a media
 * server. LiveKit owns media signalling; this service owns identity,
 * lifecycle, chat, moderation and presence. Viewer counts are approximate
 * by design (heartbeat-derived); reactions aggregate; chat is a public
 * moderated room log, not a messaging conversation.
 *
 * Single-instance caveat (same as the messaging realtime hub): socket
 * fan-out and reaction-burst windows live in process memory. Clients must
 * keep their REST poll as the source of truth.
 */
export class LiveService {
  private readonly outbox: OutboxRepository
  private readonly moderation: ModerationRepository
  /** Reaction bursts: per stream+emoji, the count in the current 1 s window. */
  private readonly bursts = new Map<string, {count: number; windowStartedAt: number}>()
  /** Last reaction per viewer per stream (rate limit, in-memory). */
  private readonly lastReactionAt = new Map<string, number>()

  constructor(
    private readonly db: ModulaDb,
    private readonly config: LiveConfig,
  ) {
    this.outbox = new OutboxRepository(db)
    this.moderation = new ModerationRepository(db)
  }

  get enabled(): boolean {
    return this.config.enabled
  }

  private requireEnabled(): void {
    if (!this.config.enabled) unavailable()
  }

  capabilities(): LiveCapabilitiesDto {
    return {
      enabled: this.config.enabled,
      maxDurationMinutes: this.config.maxDurationMinutes,
      maxCoHosts: LIVE_MAX_COHOSTS,
      minFollowers: this.config.minFollowers,
      minAge: this.config.minAge,
      maxViewers: this.config.maxViewers,
      ingestModes: ['livekit'],
      livekitUrl: this.config.livekitUrl,
    }
  }

  // ---- hosts ---------------------------------------------------------------

  private async hostsFor(actorIds: string[]): Promise<Map<string, LiveHostDto>> {
    const ids = [...new Set(actorIds.filter(Boolean))]
    const map = new Map<string, LiveHostDto>()
    if (ids.length === 0) return map
    const rows = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', 'in', ids)
      .where('deleted_at', 'is', null)
      .execute()
    for (const row of rows) map.set(row.actor_id, hostDto(row))
    return map
  }

  private async followerCount(hostActorId: string): Promise<number> {
    const row = await this.db
      .selectFrom('follows')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('followed_actor_id', '=', hostActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  private async isFollower(followerActorId: string, hostActorId: string): Promise<boolean> {
    if (followerActorId === hostActorId) return true
    const row = await this.db
      .selectFrom('follows')
      .select('id')
      .where('follower_actor_id', '=', followerActorId)
      .where('followed_actor_id', '=', hostActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return Boolean(row)
  }

  /** True when either actor blocked the other (chat/join gate). */
  private async blockedEitherDirection(actorA: string, actorB: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('blocks')
      .select('id')
      .where('deleted_at', 'is', null)
      .where(({eb, or, and}) => or([
        and([eb('blocker_actor_id', '=', actorA), eb('blocked_actor_id', '=', actorB)]),
        and([eb('blocker_actor_id', '=', actorB), eb('blocked_actor_id', '=', actorA)]),
      ]))
      .executeTakeFirst()
    return Boolean(row)
  }

  // ---- streams ---------------------------------------------------------------

  private toDto(row: StreamRow, host: LiveHostDto, viewerContext?: {isHost: boolean; isModerator: boolean; isMuted: boolean; isBanned: boolean}): LiveStreamDto {
    return {
      id: row.id,
      host,
      title: row.title,
      status: row.status,
      audience: row.audience,
      scheduledFor: row.scheduled_for ? row.scheduled_for.toISOString() : null,
      startedAt: row.started_at ? row.started_at.toISOString() : null,
      endedAt: row.ended_at ? row.ended_at.toISOString() : null,
      viewerCount: row.viewer_count,
      peakViewers: row.peak_viewers,
      chatMode: row.chat_mode,
      recordingUrl: row.recording_url,
      replayReelId: row.replay_reel_id,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      ...(viewerContext ?? {}),
    }
  }

  private async loadStream(streamId: string): Promise<StreamRow> {
    const row = await this.db.selectFrom('live_streams').selectAll().where('id', '=', streamId).executeTakeFirst()
    if (!row) hidden()
    return row
  }

  private async viewerContext(streamId: string, hostActorId: string, actorId: string): Promise<{isHost: boolean; isModerator: boolean; isMuted: boolean; isBanned: boolean}> {
    const isHost = actorId === hostActorId
    const now = new Date()
    const [mod, mute, ban] = await Promise.all([
      isHost ? Promise.resolve(null) : this.db.selectFrom('live_stream_moderators').select('actor_id').where('stream_id', '=', streamId).where('actor_id', '=', actorId).executeTakeFirst(),
      this.db.selectFrom('live_stream_mutes').select('actor_id').where('stream_id', '=', streamId).where('actor_id', '=', actorId).where('expires_at', '>', now).executeTakeFirst(),
      this.db.selectFrom('live_stream_bans').select('actor_id').where('stream_id', '=', streamId).where('actor_id', '=', actorId).where(({eb, or}) => or([eb('expires_at', 'is', null), eb('expires_at', '>', now)])).executeTakeFirst(),
    ])
    return {isHost, isModerator: isHost || Boolean(mod), isMuted: Boolean(mute), isBanned: Boolean(ban)}
  }

  private async countRecentCreates(accountActorId: string, sinceMs: number): Promise<number> {
    const since = new Date(Date.now() - sinceMs)
    const row = await this.db
      .selectFrom('live_streams')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('host_actor_id', '=', accountActorId)
      .where('created_at', '>=', since)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  private async countRecentGoLives(hostActorId: string, sinceMs: number): Promise<number> {
    const since = new Date(Date.now() - sinceMs)
    const row = await this.db
      .selectFrom('live_streams')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('host_actor_id', '=', hostActorId)
      .where('started_at', '>=', since)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  async createStream(actor: LiveActor, body: unknown): Promise<LiveStreamDto> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (title.length < LIVE_TITLE_MIN_LENGTH || title.length > LIVE_TITLE_MAX_LENGTH) {
      fail('VALIDATION_FAILED', `title must be ${LIVE_TITLE_MIN_LENGTH}..${LIVE_TITLE_MAX_LENGTH} characters`)
    }
    let scheduledFor: Date | null = null
    if (input.scheduledFor !== undefined && input.scheduledFor !== null) {
      if (typeof input.scheduledFor !== 'string') fail('VALIDATION_FAILED', 'scheduledFor must be an ISO 8601 date string')
      const parsed = new Date(input.scheduledFor)
      if (Number.isNaN(parsed.getTime())) fail('VALIDATION_FAILED', 'scheduledFor must be an ISO 8601 date string')
      const lead = parsed.getTime() - Date.now()
      if (lead < LIVE_SCHEDULE_MIN_LEAD_MS || lead > LIVE_SCHEDULE_MAX_LEAD_MS) {
        fail('VALIDATION_FAILED', 'scheduledFor must be between 1 minute and 90 days in the future')
      }
      scheduledFor = parsed
    }
    if (input.audience !== undefined && input.audience !== 'public') {
      fail('VALIDATION_FAILED', 'audience must be public in v1')
    }
    const [hour, day] = await Promise.all([this.countRecentCreates(actor.actorId, 60 * 60_000), this.countRecentCreates(actor.actorId, 24 * 60 * 60_000)])
    if (hour >= LIVE_CREATE_PER_HOUR || day >= LIVE_CREATE_PER_DAY) {
      fail('RATE_LIMITED', 'Too many live streams created', 'RATE_LIMITED')
    }
    const now = new Date()
    const id = uuidv7()
    const row = await this.db
      .insertInto('live_streams')
      .values({
        id,
        host_actor_id: actor.actorId,
        title,
        status: 'scheduled',
        audience: 'public',
        scheduled_for: scheduledFor,
        started_at: null,
        ended_at: null,
        viewer_count: 0,
        peak_viewers: 0,
        chat_mode: 'open',
        recording_url: null,
        replay_reel_id: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    await this.outbox.enqueue(this.db, {
      eventType: 'live.scheduled',
      aggregateType: 'live-stream',
      aggregateId: id,
      payload: {streamId: id, hostActorId: actor.actorId, title, scheduledFor: scheduledFor?.toISOString() ?? null},
    })
    const hosts = await this.hostsFor([actor.actorId])
    return this.toDto(row, hosts.get(actor.actorId)!)
  }

  async getStream(actor: LiveActor, streamId: string): Promise<LiveStreamDto> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    const hosts = await this.hostsFor([row.host_actor_id])
    const host = hosts.get(row.host_actor_id)
    if (!host) hidden()
    const context = await this.viewerContext(row.id, row.host_actor_id, actor.actorId)
    return this.toDto(row, host, context)
  }

  async listStreams(
    actor: LiveActor,
    query: {status?: string; limit?: unknown; cursor?: string | null},
  ): Promise<{items: LiveStreamDto[]; nextCursor: string | null; hasMore: boolean}> {
    this.requireEnabled()
    const status = query.status ?? 'live'
    if (!['live', 'scheduled', 'ended'].includes(status)) fail('VALIDATION_FAILED', 'status must be live, scheduled or ended')
    const limit = Math.min(Math.max(typeof query.limit === 'string' ? Number.parseInt(query.limit, 10) || 20 : 20, 1), 50)
    const cursor = decodeCursor(query.cursor ?? null)
    if (query.cursor && !cursor) invalidCursor()
    // Blocked/muted hosts never surface in discovery.
    const excluded = new Set([...(await this.moderation.blockedSet(actor.actorId)), ...(await this.moderation.mutedSet(actor.actorId))])
    let rows: StreamRow[]
    if (status === 'live') {
      let q = this.db.selectFrom('live_streams').selectAll().where('status', '=', 'live')
      if (cursor) {
        q = q.where(({eb, or, and}) => or([
          and([eb('viewer_count', '=', Number(cursor.k)), eb('id', '>', cursor.id)]),
          eb('viewer_count', '<', Number(cursor.k)),
        ]))
      }
      rows = await q.orderBy('viewer_count', 'desc').orderBy('id', 'asc').limit(limit + 1).execute()
    } else if (status === 'scheduled') {
      let q = this.db.selectFrom('live_streams').selectAll().where('status', '=', 'scheduled').where('scheduled_for', 'is not', null)
      if (cursor) {
        q = q.where(({eb, or, and}) => or([
          and([eb('scheduled_for', '=', new Date(String(cursor.k))), eb('id', '>', cursor.id)]),
          eb('scheduled_for', '>', new Date(String(cursor.k))),
        ]))
      }
      rows = await q.orderBy('scheduled_for', 'asc').orderBy('id', 'asc').limit(limit + 1).execute()
    } else {
      let q = this.db.selectFrom('live_streams').selectAll().where('status', '=', 'ended')
      if (cursor) {
        q = q.where(({eb, or, and}) => or([
          and([eb('ended_at', '=', new Date(String(cursor.k))), eb('id', '>', cursor.id)]),
          eb('ended_at', '<', new Date(String(cursor.k))),
        ]))
      }
      rows = await q.orderBy('ended_at', 'desc').orderBy('id', 'asc').limit(limit + 1).execute()
    }
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const visible = page.filter(row => !excluded.has(row.host_actor_id))
    const hosts = await this.hostsFor(visible.map(row => row.host_actor_id))
    const items = visible
      .map(row => ({row, host: hosts.get(row.host_actor_id)}))
      .filter((entry): entry is {row: StreamRow; host: LiveHostDto} => Boolean(entry.host))
      .map(({row, host}) => this.toDto(row, host))
    let nextCursor: string | null = null
    if (hasMore && page.length > 0) {
      const last = page[page.length - 1]!
      const key = status === 'live' ? last.viewer_count : status === 'scheduled' ? last.scheduled_for!.toISOString() : last.ended_at!.toISOString()
      nextCursor = encodeCursor(key, last.id)
    }
    return {items, nextCursor, hasMore}
  }

  /**
   * Title and chat mode, changeable while scheduled or live (find 431).
   * The title stays the host's alone; a host-appointed moderator may also
   * change the chat mode, so chat can be paused or slowed during a raid
   * without waiting for the host. Anyone else gets the same 404 as a
   * missing stream, and a banned moderator controls nothing.
   */
  async updateStream(actor: LiveActor, streamId: string, body: unknown): Promise<LiveStreamDto> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const row = await this.loadStream(streamId)
    const context = await this.viewerContext(streamId, row.host_actor_id, actor.actorId)
    if ((!context.isHost && !context.isModerator) || context.isBanned) hidden()
    if (input.title !== undefined && !context.isHost) {
      fail('FORBIDDEN', 'Only the host can change the stream title', 'LIVE_CHAT_FORBIDDEN')
    }
    if (row.status !== 'scheduled' && row.status !== 'live') {
      fail('CONFLICT', `A ${row.status} stream cannot be edited`, 'LIVE_INVALID_STATE')
    }
    const patch: Partial<{title: string; chat_mode: LiveChatMode}> = {}
    if (input.title !== undefined) {
      const title = typeof input.title === 'string' ? input.title.trim() : ''
      if (title.length < LIVE_TITLE_MIN_LENGTH || title.length > LIVE_TITLE_MAX_LENGTH) {
        fail('VALIDATION_FAILED', `title must be ${LIVE_TITLE_MIN_LENGTH}..${LIVE_TITLE_MAX_LENGTH} characters`)
      }
      patch.title = title
    }
    if (input.chatMode !== undefined) {
      if (!['open', 'slow', 'followers', 'off'].includes(String(input.chatMode))) fail('VALIDATION_FAILED', 'chatMode must be open, slow, followers or off')
      patch.chat_mode = input.chatMode as LiveChatMode
    }
    if (Object.keys(patch).length === 0) fail('VALIDATION_FAILED', 'nothing to update: send title and/or chatMode')
    // The status guard rides in the UPDATE itself: a stream that ended
    // between the read above and this write is not edited after the fact.
    const updated = await this.db
      .updateTable('live_streams')
      .set({...patch, updated_at: new Date()})
      .where('id', '=', streamId)
      .where('status', 'in', ['scheduled', 'live'])
      .returningAll()
      .executeTakeFirst()
    if (!updated) fail('CONFLICT', 'This stream can no longer be edited', 'LIVE_INVALID_STATE')
    const hosts = await this.hostsFor([updated.host_actor_id])
    return this.toDto(updated, hosts.get(updated.host_actor_id)!)
  }

  // ---- lifecycle: go-live / end / cancel -----------------------------------

  /**
   * Declare (once, immutable) or read the actor's self-declared birthdate.
   * No date-of-birth field exists anywhere in accounts/profiles today, so
   * 18+ is enforced on the honour system in v1: the birthdate is captured
   * at first go-live, stored and auditable, and cannot be changed through
   * the API. Verified age (ID check) is a launch decision for Andrei.
   */
  async declareAge(actor: LiveActor, birthdate: unknown): Promise<{birthdate: Date; declaredAt: Date}> {
    this.requireEnabled()
    const parsed = parseBirthdate(birthdate)
    if (!parsed) fail('VALIDATION_FAILED', 'birthdate must be a valid YYYY-MM-DD date in the past', 'LIVE_AGE_DECLARATION_INVALID')
    const existing = await this.db.selectFrom('live_age_declarations').selectAll().where('actor_id', '=', actor.actorId).executeTakeFirst()
    if (existing) {
      // The stored DATE arrives as local midnight; compare calendar days.
      const stored = utcDateFromDbDate(existing.birthdate)
      if (stored.toISOString().slice(0, 10) !== parsed.toISOString().slice(0, 10)) {
        fail('CONFLICT', 'A birthdate has already been declared for this account and cannot be changed', 'LIVE_AGE_DECLARATION_EXISTS')
      }
      return {birthdate: stored, declaredAt: existing.declared_at}
    }
    const now = new Date()
    const row = await this.db
      .insertInto('live_age_declarations')
      .values({actor_id: actor.actorId, birthdate: parsed, declared_at: now})
      .returningAll()
      .executeTakeFirstOrThrow()
    return {birthdate: row.birthdate, declaredAt: row.declared_at}
  }

  async goLive(actor: LiveActor, streamId: string, body: unknown): Promise<LiveStreamDto> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) hidden()
    if (!canLiveTransition(row.status, 'live')) {
      if (row.status === 'live') fail('CONFLICT', 'Stream is already live', 'LIVE_INVALID_STATE')
      fail('CONFLICT', `A ${row.status} stream cannot go live`, 'LIVE_INVALID_STATE')
    }
    // One live per host at a time (the partial unique index is the backstop).
    const otherLive = await this.db
      .selectFrom('live_streams')
      .select('id')
      .where('host_actor_id', '=', actor.actorId)
      .where('status', '=', 'live')
      .where('id', '!=', streamId)
      .executeTakeFirst()
    if (otherLive) fail('CONFLICT', 'Another stream is already live for this account', 'LIVE_ALREADY_ACTIVE')
    // 18+: a declaration on file, or a birthdate in this request (first go-live).
    // A birthdate passed when one is already on file must match it — the
    // declaration is immutable, and a different value is a 409, not a silent ignore.
    let declaration = await this.db.selectFrom('live_age_declarations').selectAll().where('actor_id', '=', actor.actorId).executeTakeFirst()
    if (input.birthdate !== undefined) {
      const declared = await this.declareAge(actor, input.birthdate)
      declaration = {actor_id: actor.actorId, birthdate: declared.birthdate, declared_at: declared.declaredAt}
    } else if (!declaration) {
      fail('VALIDATION_FAILED', 'birthdate is required at first go-live (YYYY-MM-DD)', 'LIVE_AGE_DECLARATION_REQUIRED')
    } else {
      // DB boundary only: declareAge already returns a UTC-midnight date,
      // so normalise here exactly once and never on its return value.
      declaration = {...declaration, birthdate: utcDateFromDbDate(declaration.birthdate)}
    }
    if (!isAdult(declaration.birthdate, new Date(), this.config.minAge)) {
      fail('FORBIDDEN', `Going live requires age ${this.config.minAge} or older`, 'LIVE_UNDERAGE')
    }
    // Follower threshold (configurable; 0 disables it for Founder Alpha-sized communities).
    if (this.config.minFollowers > 0) {
      const followers = await this.followerCount(actor.actorId)
      if (followers < this.config.minFollowers) {
        fail('FORBIDDEN', `Going live requires ${this.config.minFollowers} followers`, 'LIVE_MIN_FOLLOWERS', {followers, minFollowers: this.config.minFollowers})
      }
    }
    const [hour, day] = await Promise.all([this.countRecentGoLives(actor.actorId, 60 * 60_000), this.countRecentGoLives(actor.actorId, 24 * 60 * 60_000)])
    if (hour >= LIVE_GOLIVE_PER_HOUR || day >= LIVE_GOLIVE_PER_DAY) {
      fail('RATE_LIMITED', 'Too many go-lives', 'RATE_LIMITED')
    }
    const now = new Date()
    const updated = await this.db.transaction().execute(async trx => {
      const changed = await trx
        .updateTable('live_streams')
        .set({status: 'live', started_at: now, updated_at: now})
        .where('id', '=', streamId)
        .where('status', '=', 'scheduled')
        .returningAll()
        .executeTakeFirst()
      if (!changed) fail('CONFLICT', 'Stream is no longer scheduled', 'LIVE_INVALID_STATE')
      await new OutboxRepository(trx).enqueue(trx, {
        eventType: 'live.started',
        aggregateType: 'live-stream',
        aggregateId: streamId,
        payload: {streamId, hostActorId: actor.actorId, title: changed.title},
      })
      return changed
    })
    const hosts = await this.hostsFor([updated.host_actor_id])
    return this.toDto(updated, hosts.get(updated.host_actor_id)!)
  }

  async endStream(actor: LiveActor, streamId: string, body: unknown): Promise<LiveStreamDto> {
    this.requireEnabled()
    requiredObject(body, 'body')
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) hidden()
    if (!canLiveTransition(row.status, 'ended')) {
      fail('CONFLICT', `A ${row.status} stream cannot be ended`, 'LIVE_INVALID_STATE')
    }
    const now = new Date()
    const updated = await this.db.transaction().execute(async trx => {
      const changed = await trx
        .updateTable('live_streams')
        .set({status: 'ended', ended_at: now, updated_at: now})
        .where('id', '=', streamId)
        .where('status', '=', 'live')
        .returningAll()
        .executeTakeFirst()
      if (!changed) fail('CONFLICT', 'Stream is no longer live', 'LIVE_INVALID_STATE')
      // Presence rows stop counting at end; the final viewer count is the snapshot.
      await trx.deleteFrom('live_stream_viewers').where('stream_id', '=', streamId).execute()
      await new OutboxRepository(trx).enqueue(trx, {
        eventType: 'live.ended',
        aggregateType: 'live-stream',
        aggregateId: streamId,
        payload: {
          streamId,
          hostActorId: actor.actorId,
          title: changed.title,
          peakViewers: changed.peak_viewers,
          durationSeconds: changed.started_at ? Math.round((now.getTime() - changed.started_at.getTime()) / 1000) : 0,
        },
      })
      return changed
    })
    const hosts = await this.hostsFor([updated.host_actor_id])
    return this.toDto(updated, hosts.get(updated.host_actor_id)!)
  }

  async cancelStream(actor: LiveActor, streamId: string): Promise<LiveStreamDto> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) hidden()
    if (!canLiveTransition(row.status, 'cancelled')) {
      fail('CONFLICT', `A ${row.status} stream cannot be cancelled`, 'LIVE_INVALID_STATE')
    }
    const updated = await this.db
      .updateTable('live_streams')
      .set({status: 'cancelled', updated_at: new Date()})
      .where('id', '=', streamId)
      .where('status', '=', 'scheduled')
      .returningAll()
      .executeTakeFirst()
    if (!updated) fail('CONFLICT', 'Stream is no longer scheduled', 'LIVE_INVALID_STATE')
    const hosts = await this.hostsFor([updated.host_actor_id])
    return this.toDto(updated, hosts.get(updated.host_actor_id)!)
  }

  // ---- tokens ---------------------------------------------------------------

  async mintToken(actor: LiveActor, streamId: string, body: unknown): Promise<LiveTokenDto> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const role = input.role
    if (role !== 'publisher' && role !== 'subscriber') fail('VALIDATION_FAILED', 'role must be publisher or subscriber')
    const row = await this.loadStream(streamId)
    const isHost = actor.actorId === row.host_actor_id
    if (role === 'publisher') {
      if (!isHost) fail('FORBIDDEN', 'Only the host can mint a publisher token', 'LIVE_CHAT_FORBIDDEN')
      if (row.status !== 'scheduled' && row.status !== 'live') {
        fail('CONFLICT', `A ${row.status} stream cannot mint tokens`, 'LIVE_INVALID_STATE')
      }
    } else {
      if (row.status !== 'live') fail('CONFLICT', 'Only live streams mint subscriber tokens', 'LIVE_INVALID_STATE')
      if (await this.isBanned(row.id, actor.actorId)) fail('FORBIDDEN', 'You are banned from this stream', 'LIVE_VIEWER_BANNED')
      if (await this.blockedEitherDirection(actor.actorId, row.host_actor_id)) hidden()
      const viewers = await this.currentViewerCount(row.id)
      if (viewers >= this.config.maxViewers) fail('FORBIDDEN', 'This stream is at its viewer limit', 'LIVE_VIEWER_LIMIT')
    }
    // Locals, not `this.config.*`: property narrowing does not survive the
    // await below, so capture the checked values here.
    const livekitUrl = this.config.livekitUrl
    const livekitApiKey = this.config.livekitApiKey
    const livekitApiSecret = this.config.livekitApiSecret
    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) unavailable()
    const host = (await this.hostsFor([row.host_actor_id])).get(row.host_actor_id)
    const minted = mintLiveKitToken({
      apiKey: livekitApiKey,
      apiSecret: livekitApiSecret,
      room: roomNameFor(row.id),
      identity: actor.actorId,
      name: isHost ? (host?.displayName ?? 'Host') : (await this.hostsFor([actor.actorId])).get(actor.actorId)?.displayName ?? 'Viewer',
      role,
      ttlSeconds: Math.floor(LIVE_TOKEN_TTL_MS / 1000),
    })
    return {
      token: minted.token,
      url: livekitUrl,
      room: roomNameFor(row.id),
      identity: actor.actorId,
      role,
      expiresAt: minted.expiresAt.toISOString(),
    }
  }

  // ---- viewers (presence, not rows-per-view) ---------------------------------

  private async isBanned(streamId: string, actorId: string): Promise<boolean> {
    const now = new Date()
    const row = await this.db
      .selectFrom('live_stream_bans')
      .select('actor_id')
      .where('stream_id', '=', streamId)
      .where('actor_id', '=', actorId)
      .where(({eb, or}) => or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
      .executeTakeFirst()
    return Boolean(row)
  }

  /** Count of heartbeats fresh enough to count (last 60 s). */
  private async currentViewerCount(streamId: string): Promise<number> {
    const since = new Date(Date.now() - LIVE_VIEWER_STALE_MS)
    const row = await this.db
      .selectFrom('live_stream_viewers')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('stream_id', '=', streamId)
      .where('last_heartbeat_at', '>=', since)
      .executeTakeFirstOrThrow()
    return Number(row.count)
  }

  /** Recompute the stored viewer count from fresh heartbeats; returns the count. */
  private async refreshViewerCount(streamId: string): Promise<number> {
    const count = await this.currentViewerCount(streamId)
    await this.db
      .updateTable('live_streams')
      .set({viewer_count: count, peak_viewers: sql`GREATEST(peak_viewers, ${count})`, updated_at: new Date()})
      .where('id', '=', streamId)
      .execute()
    return count
  }

  async join(actor: LiveActor, streamId: string): Promise<{viewerCount: number; peakViewers: number}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    if (row.status !== 'live') fail('CONFLICT', 'Only live streams can be joined', 'LIVE_INVALID_STATE')
    if (await this.isBanned(row.id, actor.actorId)) fail('FORBIDDEN', 'You are banned from this stream', 'LIVE_VIEWER_BANNED')
    if (await this.blockedEitherDirection(actor.actorId, row.host_actor_id)) hidden()
    const viewers = await this.currentViewerCount(row.id)
    if (viewers >= this.config.maxViewers && actor.actorId !== row.host_actor_id) {
      fail('FORBIDDEN', 'This stream is at its viewer limit', 'LIVE_VIEWER_LIMIT')
    }
    const now = new Date()
    await this.db
      .insertInto('live_stream_viewers')
      .values({stream_id: row.id, actor_id: actor.actorId, joined_at: now, last_heartbeat_at: now})
      .onConflict(conflict => conflict.columns(['stream_id', 'actor_id']).doUpdateSet({last_heartbeat_at: now}))
      .execute()
    const count = await this.refreshViewerCount(row.id)
    const peak = await this.db.selectFrom('live_streams').select('peak_viewers').where('id', '=', row.id).executeTakeFirstOrThrow()
    return {viewerCount: count, peakViewers: peak.peak_viewers}
  }

  async leave(actor: LiveActor, streamId: string): Promise<{viewerCount: number}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    await this.db.deleteFrom('live_stream_viewers').where('stream_id', '=', row.id).where('actor_id', '=', actor.actorId).execute()
    const count = row.status === 'live' ? await this.refreshViewerCount(row.id) : row.viewer_count
    return {viewerCount: count}
  }

  async heartbeat(actor: LiveActor, streamId: string): Promise<{viewerCount: number; peakViewers: number}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    if (row.status !== 'live') fail('CONFLICT', 'Only live streams take heartbeats', 'LIVE_INVALID_STATE')
    if (await this.isBanned(row.id, actor.actorId)) fail('FORBIDDEN', 'You are banned from this stream', 'LIVE_VIEWER_BANNED')
    const now = new Date()
    const existing = await this.db
      .selectFrom('live_stream_viewers')
      .select('last_heartbeat_at')
      .where('stream_id', '=', row.id)
      .where('actor_id', '=', actor.actorId)
      .executeTakeFirst()
    if (!existing) {
      // No join row yet: treat the first heartbeat as a join.
      return this.join(actor, streamId)
    }
    if (now.getTime() - existing.last_heartbeat_at.getTime() < LIVE_HEARTBEAT_MIN_INTERVAL_MS) {
      return {viewerCount: row.viewer_count, peakViewers: row.peak_viewers}
    }
    await this.db
      .updateTable('live_stream_viewers')
      .set({last_heartbeat_at: now})
      .where('stream_id', '=', row.id)
      .where('actor_id', '=', actor.actorId)
      .execute()
    const count = await this.refreshViewerCount(row.id)
    const peak = await this.db.selectFrom('live_streams').select('peak_viewers').where('id', '=', row.id).executeTakeFirstOrThrow()
    return {viewerCount: count, peakViewers: peak.peak_viewers}
  }

  async listViewers(
    actor: LiveActor,
    streamId: string,
    query: {limit?: unknown},
  ): Promise<{viewerCount: number; peakViewers: number; items: LiveViewerDto[]}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    const limit = Math.min(Math.max(typeof query.limit === 'string' ? Number.parseInt(query.limit, 10) || LIVE_VIEWERS_SAMPLE : LIVE_VIEWERS_SAMPLE, 1), LIVE_VIEWERS_SAMPLE)
    const since = new Date(Date.now() - LIVE_VIEWER_STALE_MS)
    const viewers = await this.db
      .selectFrom('live_stream_viewers')
      .innerJoin('profiles', 'profiles.actor_id', 'live_stream_viewers.actor_id')
      .leftJoin('follows', join =>
        join
          .onRef('follows.follower_actor_id', '=', 'live_stream_viewers.actor_id')
          .on('follows.followed_actor_id', '=', row.host_actor_id)
          .on('follows.deleted_at', 'is', null),
      )
      .select([
        'live_stream_viewers.actor_id as actor_id',
        'profiles.handle as handle',
        'profiles.display_name as display_name',
        'profiles.avatar_url as avatar_url',
        'live_stream_viewers.joined_at as joined_at',
        sql<number>`CASE WHEN follows.id IS NULL THEN 0 ELSE 1 END`.as('is_follower'),
      ])
      .where('live_stream_viewers.stream_id', '=', row.id)
      .where('live_stream_viewers.last_heartbeat_at', '>=', since)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('is_follower', 'desc')
      .orderBy('live_stream_viewers.joined_at', 'asc')
      .limit(limit)
      .execute()
    void actor
    return {
      viewerCount: row.viewer_count,
      peakViewers: row.peak_viewers,
      items: viewers.map(v => ({
        actorId: v.actor_id,
        handle: v.handle,
        displayName: v.display_name,
        avatarUrl: v.avatar_url,
        isFollower: v.is_follower === 1,
        joinedAt: v.joined_at.toISOString(),
      })),
    }
  }

  /** Actor ids with a fresh heartbeat — the socket fan-out set for a stream. */
  async recentViewerActorIds(streamId: string): Promise<string[]> {
    const since = new Date(Date.now() - LIVE_VIEWER_STALE_MS)
    const rows = await this.db
      .selectFrom('live_stream_viewers')
      .select('actor_id')
      .where('stream_id', '=', streamId)
      .where('last_heartbeat_at', '>=', since)
      .execute()
    return rows.map(r => r.actor_id)
  }

  // ---- live chat ---------------------------------------------------------------

  private async chatGuard(streamId: string, actorId: string): Promise<{row: StreamRow; isHostOrMod: boolean; isMuted: boolean}> {
    const row = await this.loadStream(streamId)
    if (row.status !== 'live') fail('CONFLICT', 'Chat is only open while live', 'LIVE_INVALID_STATE')
    if (await this.isBanned(streamId, actorId)) fail('FORBIDDEN', 'You are banned from this stream', 'LIVE_VIEWER_BANNED')
    const context = await this.viewerContext(streamId, row.host_actor_id, actorId)
    return {row, isHostOrMod: context.isHost || context.isModerator, isMuted: context.isMuted}
  }

  private async keywordFilters(streamId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('live_stream_keyword_filters').select('keyword').where('stream_id', '=', streamId).execute()
    return rows.map(r => r.keyword)
  }

  async sendChat(actor: LiveActor, streamId: string, body: unknown): Promise<LiveChatMessageDto> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const text = typeof input.body === 'string' ? input.body.trim() : ''
    if (text.length < LIVE_CHAT_MIN_LENGTH || text.length > LIVE_CHAT_MAX_LENGTH) {
      fail('VALIDATION_FAILED', `body must be ${LIVE_CHAT_MIN_LENGTH}..${LIVE_CHAT_MAX_LENGTH} characters`)
    }
    const {row, isHostOrMod, isMuted} = await this.chatGuard(streamId, actor.actorId)
    if (isMuted) fail('FORBIDDEN', 'You are muted in this stream', 'LIVE_CHAT_FORBIDDEN')
    if (row.chat_mode === 'off' && !isHostOrMod) fail('FORBIDDEN', 'Chat is off for this stream', 'LIVE_CHAT_OFF')
    if (!mayChatInMode(row.chat_mode, isHostOrMod, await this.isFollower(actor.actorId, row.host_actor_id))) {
      fail('FORBIDDEN', 'Only followers can chat in this stream', 'LIVE_CHAT_FORBIDDEN')
    }
    const blocked = matchesKeywordFilter(text, await this.keywordFilters(streamId))
    if (blocked) fail('FORBIDDEN', 'Message contains a blocked word', 'LIVE_CHAT_FORBIDDEN', {keyword: blocked})
    // Rate limit: one message per 2 s (10 s in slow mode) per viewer.
    const minInterval = row.chat_mode === 'slow' && !isHostOrMod ? LIVE_CHAT_SLOW_MODE_MS : LIVE_CHAT_MIN_INTERVAL_MS
    const last = await this.db
      .selectFrom('live_chat_messages')
      .select('created_at')
      .where('stream_id', '=', streamId)
      .where('actor_id', '=', actor.actorId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (last && Date.now() - last.created_at.getTime() < minInterval) {
      fail('RATE_LIMITED', row.chat_mode === 'slow' && !isHostOrMod ? 'Slow mode is on: wait before sending again' : 'You are sending messages too quickly', row.chat_mode === 'slow' && !isHostOrMod ? 'LIVE_CHAT_SLOW_MODE' : 'RATE_LIMITED')
    }
    const now = new Date()
    const message = await this.db
      .insertInto('live_chat_messages')
      .values({id: uuidv7(), stream_id: streamId, actor_id: actor.actorId, body: text, created_at: now, deleted_at: null, deleted_by: null})
      .returningAll()
      .executeTakeFirstOrThrow()
    const hosts = await this.hostsFor([actor.actorId])
    const sender = hosts.get(actor.actorId)
    if (!sender) hidden()
    return {id: message.id, streamId, actor: sender, body: message.body, createdAt: message.created_at.toISOString()}
  }

  async listChat(
    actor: LiveActor,
    streamId: string,
    query: {limit?: unknown; cursor?: string | null},
  ): Promise<{items: LiveChatMessageDto[]; nextCursor: string | null; hasMore: boolean}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    if (row.status === 'ended' && row.ended_at && Date.now() - row.ended_at.getTime() > LIVE_CHAT_RETENTION_AFTER_END_MS) {
      fail('NOT_FOUND', 'Chat history is no longer available for this stream', 'LIVE_CHAT_EXPIRED')
    }
    if (row.status !== 'live' && row.status !== 'ended') {
      fail('CONFLICT', 'Chat history is only available while live or shortly after', 'LIVE_INVALID_STATE')
    }
    const limit = Math.min(Math.max(typeof query.limit === 'string' ? Number.parseInt(query.limit, 10) || 50 : 50, 1), 100)
    const cursor = decodeCursor(query.cursor ?? null)
    if (query.cursor && !cursor) invalidCursor()
    let q = this.db
      .selectFrom('live_chat_messages')
      .innerJoin('profiles', 'profiles.actor_id', 'live_chat_messages.actor_id')
      .select([
        'live_chat_messages.id as id',
        'live_chat_messages.stream_id as stream_id',
        'live_chat_messages.actor_id as actor_id',
        'live_chat_messages.body as body',
        'live_chat_messages.created_at as created_at',
        'profiles.handle as handle',
        'profiles.display_name as display_name',
        'profiles.avatar_url as avatar_url',
      ])
      .where('live_chat_messages.stream_id', '=', streamId)
      .where('live_chat_messages.deleted_at', 'is', null)
      .where('profiles.deleted_at', 'is', null)
    if (cursor) {
      q = q.where(({eb, or, and}) => or([
        and([eb('live_chat_messages.created_at', '=', new Date(String(cursor.k))), eb('live_chat_messages.id', '<', cursor.id)]),
        eb('live_chat_messages.created_at', '<', new Date(String(cursor.k))),
      ]))
    }
    const rows = await q.orderBy('live_chat_messages.created_at', 'desc').orderBy('live_chat_messages.id', 'desc').limit(limit + 1).execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const items: LiveChatMessageDto[] = page.map(m => ({
      id: m.id,
      streamId: m.stream_id,
      actor: {actorId: m.actor_id, handle: m.handle, displayName: m.display_name, avatarUrl: m.avatar_url},
      body: m.body,
      createdAt: m.created_at.toISOString(),
    }))
    let nextCursor: string | null = null
    if (hasMore && page.length > 0) {
      const last = page[page.length - 1]!
      nextCursor = encodeCursor(last.created_at.toISOString(), last.id)
    }
    void actor
    return {items, nextCursor, hasMore}
  }

  async deleteChat(actor: LiveActor, streamId: string, messageId: string): Promise<{deleted: true}> {
    this.requireEnabled()
    const {isHostOrMod} = await this.chatGuard(streamId, actor.actorId)
    if (!isHostOrMod) fail('FORBIDDEN', 'Only the host or a moderator can delete chat messages', 'LIVE_CHAT_FORBIDDEN')
    const updated = await this.db
      .updateTable('live_chat_messages')
      .set({deleted_at: new Date(), deleted_by: actor.actorId})
      .where('id', '=', messageId)
      .where('stream_id', '=', streamId)
      .where('deleted_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) fail('NOT_FOUND', 'Chat message not found')
    return {deleted: true as const}
  }

  // ---- reactions (aggregated, not stored per reaction) ------------------------

  async sendReaction(actor: LiveActor, streamId: string, body: unknown): Promise<{emoji: string; total: number; burstCount: number}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    if (!isAllowedReaction(input.emoji)) {
      fail('VALIDATION_FAILED', `emoji must be one of ${LIVE_REACTION_EMOJIS.join(' ')}`, 'LIVE_INVALID_EMOJI')
    }
    const emoji = input.emoji
    const row = await this.loadStream(streamId)
    if (row.status !== 'live') fail('CONFLICT', 'Reactions are only open while live', 'LIVE_INVALID_STATE')
    if (await this.isBanned(streamId, actor.actorId)) fail('FORBIDDEN', 'You are banned from this stream', 'LIVE_VIEWER_BANNED')
    const lastKey = `${streamId}:${actor.actorId}`
    const lastAt = this.lastReactionAt.get(lastKey) ?? 0
    if (Date.now() - lastAt < LIVE_REACTION_MIN_INTERVAL_MS) {
      fail('RATE_LIMITED', 'You are reacting too quickly', 'RATE_LIMITED')
    }
    this.lastReactionAt.set(lastKey, Date.now())
    const now = new Date()
    const updated = await this.db
      .insertInto('live_stream_reactions')
      .values({stream_id: streamId, emoji, count: 1, updated_at: now})
      .onConflict(conflict => conflict.columns(['stream_id', 'emoji']).doUpdateSet({count: sql`live_stream_reactions.count + 1`, updated_at: now}))
      .returningAll()
      .executeTakeFirstOrThrow()
    // Burst window: reactions in the same 1 s window aggregate into one
    // live.reaction.burst event so clients render floating hearts without
    // a row per heart.
    const burstKey = `${streamId}:${emoji}`
    const burst = this.bursts.get(burstKey)
    const windowStartedAt = burst && Date.now() - burst.windowStartedAt < LIVE_REACTION_BURST_WINDOW_MS ? burst.windowStartedAt : Date.now()
    const burstCount = (burst && Date.now() - burst.windowStartedAt < LIVE_REACTION_BURST_WINDOW_MS ? burst.count : 0) + 1
    this.bursts.set(burstKey, {count: burstCount, windowStartedAt})
    return {emoji, total: updated.count, burstCount}
  }

  async listReactions(actor: LiveActor, streamId: string): Promise<{reactions: LiveReactionTotalDto[]}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    const rows = await this.db
      .selectFrom('live_stream_reactions')
      .select(['emoji', 'count'])
      .where('stream_id', '=', row.id)
      .orderBy('count', 'desc')
      .execute()
    void actor
    return {reactions: rows.map(r => ({emoji: r.emoji, count: r.count}))}
  }

  // ---- host moderation ----------------------------------------------------------

  private async requireHostOrMod(streamId: string, actorId: string): Promise<StreamRow> {
    const row = await this.loadStream(streamId)
    const context = await this.viewerContext(streamId, row.host_actor_id, actorId)
    if (!context.isHost && !context.isModerator) fail('FORBIDDEN', 'Only the host or a moderator can do this', 'LIVE_CHAT_FORBIDDEN')
    return row
  }

  async listModerators(actor: LiveActor, streamId: string): Promise<{moderators: LiveModeratorDto[]}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    const rows = await this.db
      .selectFrom('live_stream_moderators')
      .innerJoin('profiles', 'profiles.actor_id', 'live_stream_moderators.actor_id')
      .select([
        'live_stream_moderators.actor_id as actor_id',
        'live_stream_moderators.granted_by as granted_by',
        'live_stream_moderators.granted_at as granted_at',
        'profiles.handle as handle',
        'profiles.display_name as display_name',
        'profiles.avatar_url as avatar_url',
      ])
      .where('live_stream_moderators.stream_id', '=', row.id)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('live_stream_moderators.granted_at', 'asc')
      .execute()
    void actor
    return {moderators: rows.map(r => ({actorId: r.actor_id, handle: r.handle, displayName: r.display_name, avatarUrl: r.avatar_url, grantedBy: r.granted_by, grantedAt: r.granted_at.toISOString()}))}
  }

  async addModerator(actor: LiveActor, streamId: string, body: unknown): Promise<{moderators: LiveModeratorDto[]}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const targetActorId = typeof input.actorId === 'string' ? input.actorId : ''
    if (!targetActorId) fail('VALIDATION_FAILED', 'actorId is required')
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) fail('FORBIDDEN', 'Only the host can appoint moderators', 'LIVE_CHAT_FORBIDDEN')
    if (targetActorId === row.host_actor_id) fail('VALIDATION_FAILED', 'The host is always a moderator')
    const target = await this.db.selectFrom('profiles').select('actor_id').where('actor_id', '=', targetActorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!target) fail('NOT_FOUND', 'Account not found')
    const now = new Date()
    await this.db
      .insertInto('live_stream_moderators')
      .values({stream_id: streamId, actor_id: targetActorId, granted_by: actor.actorId, granted_at: now})
      .onConflict(conflict => conflict.doNothing())
      .execute()
    return this.listModerators(actor, streamId)
  }

  async removeModerator(actor: LiveActor, streamId: string, targetActorId: string): Promise<{moderators: LiveModeratorDto[]}> {
    this.requireEnabled()
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) fail('FORBIDDEN', 'Only the host can remove moderators', 'LIVE_CHAT_FORBIDDEN')
    await this.db.deleteFrom('live_stream_moderators').where('stream_id', '=', streamId).where('actor_id', '=', targetActorId).execute()
    return this.listModerators(actor, streamId)
  }

  async mute(actor: LiveActor, streamId: string, body: unknown): Promise<{muted: boolean; expiresAt: string}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const targetActorId = typeof input.actorId === 'string' ? input.actorId : ''
    if (!targetActorId) fail('VALIDATION_FAILED', 'actorId is required')
    const row = await this.requireHostOrMod(streamId, actor.actorId)
    if (targetActorId === row.host_actor_id) fail('VALIDATION_FAILED', 'The host cannot be muted')
    const minutes = input.minutes === undefined ? LIVE_MUTE_DEFAULT_MINUTES : input.minutes
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > LIVE_MUTE_MAX_MINUTES) {
      fail('VALIDATION_FAILED', `minutes must be a whole number between 1 and ${LIVE_MUTE_MAX_MINUTES}`)
    }
    const now = new Date()
    const expiresAt = new Date(now.getTime() + minutes * 60_000)
    await this.db
      .insertInto('live_stream_mutes')
      .values({stream_id: streamId, actor_id: targetActorId, muted_by: actor.actorId, expires_at: expiresAt, created_at: now})
      .onConflict(conflict => conflict.columns(['stream_id', 'actor_id']).doUpdateSet({muted_by: actor.actorId, expires_at: expiresAt}))
      .execute()
    return {muted: true, expiresAt: expiresAt.toISOString()}
  }

  async ban(actor: LiveActor, streamId: string, body: unknown): Promise<{banned: boolean}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const targetActorId = typeof input.actorId === 'string' ? input.actorId : ''
    if (!targetActorId) fail('VALIDATION_FAILED', 'actorId is required')
    const row = await this.requireHostOrMod(streamId, actor.actorId)
    if (targetActorId === row.host_actor_id) fail('VALIDATION_FAILED', 'The host cannot be banned')
    const reason = optionalText(input.reason, 500, 'reason')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('live_stream_bans')
        .values({stream_id: streamId, actor_id: targetActorId, banned_by: actor.actorId, reason, expires_at: null, created_at: now})
        .onConflict(conflict => conflict.columns(['stream_id', 'actor_id']).doUpdateSet({banned_by: actor.actorId, reason, expires_at: null}))
        .execute()
      // A banned viewer stops counting immediately.
      await trx.deleteFrom('live_stream_viewers').where('stream_id', '=', streamId).where('actor_id', '=', targetActorId).execute()
    })
    return {banned: true}
  }

  async unban(actor: LiveActor, streamId: string, targetActorId: string): Promise<{banned: boolean}> {
    this.requireEnabled()
    await this.requireHostOrMod(streamId, actor.actorId)
    await this.db.deleteFrom('live_stream_bans').where('stream_id', '=', streamId).where('actor_id', '=', targetActorId).execute()
    return {banned: false}
  }

  async listKeywordFilters(actor: LiveActor, streamId: string): Promise<{keywords: string[]}> {
    this.requireEnabled()
    await this.requireHostOrMod(streamId, actor.actorId)
    return {keywords: await this.keywordFilters(streamId)}
  }

  async setKeywordFilters(actor: LiveActor, streamId: string, body: unknown): Promise<{keywords: string[]}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const row = await this.loadStream(streamId)
    if (row.host_actor_id !== actor.actorId) fail('FORBIDDEN', 'Only the host can set keyword filters', 'LIVE_CHAT_FORBIDDEN')
    if (!Array.isArray(input.keywords)) fail('VALIDATION_FAILED', 'keywords must be an array of strings')
    if (input.keywords.length > LIVE_KEYWORD_FILTERS_MAX) fail('VALIDATION_FAILED', `at most ${LIVE_KEYWORD_FILTERS_MAX} keywords`)
    const keywords = [...new Set(input.keywords.map(k => (typeof k === 'string' ? k.trim().toLowerCase() : '')))]
    for (const keyword of keywords) {
      if (!keyword || keyword.length > LIVE_KEYWORD_MAX_LENGTH) fail('VALIDATION_FAILED', `keywords must be 1..${LIVE_KEYWORD_MAX_LENGTH} characters`)
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('live_stream_keyword_filters').where('stream_id', '=', streamId).execute()
      if (keywords.length > 0) {
        await trx
          .insertInto('live_stream_keyword_filters')
          .values(keywords.map(keyword => ({stream_id: streamId, keyword, created_by: actor.actorId, created_at: now})))
          .execute()
      }
    })
    return {keywords}
  }

  async report(actor: LiveActor, streamId: string, body: unknown): Promise<{report: unknown}> {
    this.requireEnabled()
    const input = requiredObject(body, 'body')
    const row = await this.loadStream(streamId)
    const report = await this.moderation.createReport(actor.actorId, {
      targetType: 'live-stream',
      targetId: row.id,
      category: typeof input.category === 'string' ? (input.category as never) : 'other',
      details: typeof input.details === 'string' ? input.details : undefined,
    })
    return {report}
  }

  // ---- discovery ---------------------------------------------------------------

  /**
   * Live-now streams for the Discover feed (ranked above ordinary posts).
   * Blocked/muted hosts are excluded; public only (the only audience in v1).
   */
  async listLiveForFeed(viewerActorId: string | null, limit: number): Promise<LiveStreamDto[]> {
    if (!this.config.enabled) return []
    const rows = await this.db
      .selectFrom('live_streams')
      .selectAll()
      .where('status', '=', 'live')
      .orderBy('viewer_count', 'desc')
      .orderBy('started_at', 'desc')
      .limit(limit)
      .execute()
    if (rows.length === 0) return []
    let excluded = new Set<string>()
    if (viewerActorId) {
      excluded = new Set([...(await this.moderation.blockedSet(viewerActorId)), ...(await this.moderation.mutedSet(viewerActorId))])
    }
    const visible = rows.filter(row => !excluded.has(row.host_actor_id))
    const hosts = await this.hostsFor(visible.map(row => row.host_actor_id))
    return visible
      .map(row => ({row, host: hosts.get(row.host_actor_id)}))
      .filter((entry): entry is {row: StreamRow; host: LiveHostDto} => Boolean(entry.host))
      .map(({row, host}) => this.toDto(row, host))
  }
}
