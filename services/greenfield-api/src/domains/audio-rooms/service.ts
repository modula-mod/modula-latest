import {randomUUID} from 'node:crypto'
import type {
  AudioRoomCapabilitiesDto,
  AudioRoomClipDto,
  AudioRoomDto,
  AudioRoomInviteDto,
  AudioRoomParticipantDto,
  AudioRoomReactionKind,
  AudioRoomReactionSummaryDto,
  AudioRoomRecordingDto,
  AudioRoomRole,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {CallsConfig} from '../../config/env.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {
  CALL_SIGNALLING_HEARTBEAT_MS,
  CALL_SIGNALLING_PROTOCOL_VERSION,
  CALL_TICKET_TTL_MS,
  hashTicket,
  iceServersFor,
  newTicket,
  turnCredentials,
  type IceServer,
} from '../calls/policy.js'
import {
  AUDIO_ROOM_CREDENTIALS_PER_HOUR,
  AUDIO_ROOM_MAX_CO_HOSTS,
  AUDIO_ROOM_MAX_DURATION_MS,
  AUDIO_ROOM_MAX_SPEAKERS,
  AUDIO_ROOM_REACTION_KINDS,
  canTransition,
  isReactionKind,
  isSpeakingRole,
  parseScheduledAt,
  validateClipRange,
  validateRoomDescription,
  validateRoomTitle,
  type AudioRoomInviteRole,
  type AudioRoomStatus,
} from './policy.js'

type Trx = Transaction<Database>
type RoomRow = Database['greenfield_audio_rooms']
type ParticipantRow = Database['greenfield_audio_room_participants']

export type AudioRoomActor = {actorId: string; sessionId: string; accountId: string}

export type AudioRoomCreateInput = {
  title: string
  description?: string | null
  scheduledAt?: string | null
  recordingEnabled?: boolean
}

export type AudioRoomRequestContext = {requestId?: string | null; correlationId?: string | null; accountId?: string | null}

export class AudioRoomError extends Error {
  constructor(
    readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'RATE_LIMITED' | 'CAPABILITY_UNAVAILABLE' | 'SERVER_ERROR',
    message: string,
    readonly reason?: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

const fail = (...args: ConstructorParameters<typeof AudioRoomError>): never => { throw new AudioRoomError(...args) }
const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null)

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: unknown): {at: Date; id: string} | null {
  if (typeof cursor !== 'string' || !cursor) return null
  try {
    const [stamp, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    const at = new Date(stamp ?? '')
    if (!id || Number.isNaN(at.getTime())) return null
    return {at, id}
  } catch {
    return null
  }
}

function strictBody(raw: unknown, allowed: string[]): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('VALIDATION_FAILED', 'Body must be an object')
  const body = raw as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) fail('VALIDATION_FAILED', `Unknown field ${key}`)
  }
  return body
}

function policyError(error: unknown): never {
  if (error instanceof Error) throw domainError('VALIDATION_FAILED', error.message)
  throw domainError('VALIDATION_FAILED', 'Invalid input')
}

async function advisoryLock(trx: Trx, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
}

/**
 * Live audio rooms (P5, X Spaces model; migration 144).
 *
 * Host + co-hosts + speakers share 13 speaking seats; listeners are
 * unlimited. Rooms are scheduled or live (4h max, lazily ended like the
 * post-poll lazy close), can be recorded metadata-first and clipped.
 * The media plane reuses the calls infrastructure: TURN credentials from
 * the calls TURN config and signalling tickets + the shared
 * CallSignallingHub for SDP/ICE relay between speaking peers.
 */
export class AudioRoomsService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: CallsConfig,
    private readonly options: {publicApiUrl: string},
  ) {}

  capabilities(): AudioRoomCapabilitiesDto {
    return {
      enabled: this.config.enabled,
      maxSpeakers: AUDIO_ROOM_MAX_SPEAKERS,
      maxCoHosts: AUDIO_ROOM_MAX_CO_HOSTS,
      maxDurationMs: AUDIO_ROOM_MAX_DURATION_MS,
      maxScheduleAheadMs: 30 * 24 * 60 * 60 * 1000,
      reactionKinds: [...AUDIO_ROOM_REACTION_KINDS],
      recording: true,
    }
  }

  private requireEnabled(): void {
    if (!this.config.enabled) fail('CAPABILITY_UNAVAILABLE', 'Audio rooms are not available', 'CALLS_UNAVAILABLE')
  }

  // ---- shared lookups ----------------------------------------------------------

  private async profiles(actorIds: string[], db: ModulaDb | Trx = this.db): Promise<Map<string, AudioRoomParticipantDto>> {
    const map = new Map<string, AudioRoomParticipantDto>()
    if (actorIds.length === 0) return map
    const rows = await db.selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', 'in', [...new Set(actorIds)])
      .execute()
    for (const row of rows) {
      map.set(row.actor_id, {
        id: row.actor_id, handle: row.handle, displayName: row.display_name, avatarUrl: row.avatar_url,
        role: 'listener', state: 'joined', handRaised: false, mutedByHost: false, joinedAt: null, leftAt: null,
      })
    }
    for (const id of actorIds) {
      if (!map.has(id)) {
        map.set(id, {id, handle: '', displayName: 'Member', avatarUrl: null, role: 'listener', state: 'joined', handRaised: false, mutedByHost: false, joinedAt: null, leftAt: null})
      }
    }
    return map
  }

  private async blockedBetween(db: ModulaDb | Trx, a: string, b: string): Promise<boolean> {
    const row = await db.selectFrom('blocks').select('id')
      .where('deleted_at', 'is', null)
      .where(({eb, or, and}) => or([
        and([eb('blocker_actor_id', '=', a), eb('blocked_actor_id', '=', b)]),
        and([eb('blocker_actor_id', '=', b), eb('blocked_actor_id', '=', a)]),
      ]))
      .executeTakeFirst()
    return Boolean(row)
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const row = await this.db.selectFrom('actors').select('account_id').where('id', '=', actorId).executeTakeFirst()
    if (!row?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return row.account_id
  }

  private async actorExists(actorId: string): Promise<boolean> {
    const row = await this.db.selectFrom('actors').select('id').where('id', '=', actorId).executeTakeFirst()
    return Boolean(row)
  }

  private async loadRoom(roomId: string): Promise<RoomRow> {
    const room = await this.db.selectFrom('greenfield_audio_rooms').selectAll()
      .where('room_id', '=', roomId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!room) throw new AudioRoomError('NOT_FOUND', 'Audio room not found')
    return room
  }

  private async participantsFor(roomId: string, db: ModulaDb | Trx = this.db): Promise<ParticipantRow[]> {
    return db.selectFrom('greenfield_audio_room_participants').selectAll()
      .where('room_id', '=', roomId).orderBy('joined_at', 'asc').execute()
  }

  private async participantRow(roomId: string, actorId: string, db: ModulaDb | Trx = this.db): Promise<ParticipantRow | undefined> {
    return db.selectFrom('greenfield_audio_room_participants').selectAll()
      .where('room_id', '=', roomId).where('actor_id', '=', actorId).executeTakeFirst()
  }

  /** Lazily ends a live room past the 4h cap, like the post-poll lazy close. */
  private async expireIfOverdue(roomId: string, context: AudioRoomRequestContext = {}): Promise<void> {
    const room = await this.db.selectFrom('greenfield_audio_rooms').selectAll()
      .where('room_id', '=', roomId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!room || room.status !== 'live' || !room.started_at) return
    if (Date.now() < room.started_at.getTime() + AUDIO_ROOM_MAX_DURATION_MS) return
    const now = new Date()
    const accountId = await this.accountIdForActor(room.host_actor_id).catch(() => null)
    if (!accountId) return
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_audio_rooms')
        .set({status: 'ended', ended_at: now, updated_at: now, version: room.version + 1})
        .where('room_id', '=', roomId).where('status', '=', 'live').execute()
      await new AuditRepository(trx).append('audio-room.ended', {reason: 'max_duration'}, {
        type: 'audioRoom', id: roomId, actorId: room.host_actor_id,
      }, {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null})
      await this.publish(trx, {
        eventType: 'audio-room.ended', aggregateType: 'audioRoom', aggregateId: roomId,
        actorId: room.host_actor_id, accountId, payload: {roomId, reason: 'max_duration'}, context,
      })
    })
  }

  private async publish(trx: Trx, input: {
    eventType: string
    aggregateType: string
    aggregateId: string
    actorId: string
    accountId: string
    version?: number
    payload: Record<string, unknown>
    context: AudioRoomRequestContext
  }): Promise<void> {
    await new GreenfieldEventBus(trx).publish({
      eventType: input.eventType,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      aggregateVersion: input.version ?? null,
      accountId: input.accountId,
      actorId: input.actorId,
      requestId: input.context.requestId ?? null,
      correlationId: input.context.correlationId ?? input.context.requestId ?? null,
      visibility: 'public',
      classification: 'internal',
      payload: input.payload,
      metadata: {source: 'greenfield.audio-rooms'},
    })
  }

  private async audit(trx: Trx, eventType: string, data: Record<string, unknown>, roomId: string, actorId: string, accountId: string, context: AudioRoomRequestContext): Promise<void> {
    await new AuditRepository(trx).append(eventType, data, {type: 'audioRoom', id: roomId, actorId}, {
      accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null,
    })
  }

  private async roomDto(row: RoomRow, viewerActorId: string | null, db: ModulaDb | Trx = this.db): Promise<AudioRoomDto> {
    const parts = await this.participantsFor(row.room_id, db)
    const joined = parts.filter(p => p.state === 'joined')
    const ids = [...new Set([row.host_actor_id, ...parts.map(p => p.actor_id)])]
    const profiles = await this.profiles(ids, db)
    const toDto = (p: ParticipantRow): AudioRoomParticipantDto => {
      const base = profiles.get(p.actor_id)!
      return {...base, role: p.role, state: p.state, handRaised: p.hand_raised, mutedByHost: p.muted_by_host, joinedAt: iso(p.joined_at), leftAt: iso(p.left_at)}
    }
    const hostRow = parts.find(p => p.actor_id === row.host_actor_id)
    const host = hostRow ? toDto(hostRow) : {...profiles.get(row.host_actor_id)!, role: 'host' as const, state: 'joined' as const}
    return {
      id: row.room_id,
      title: row.title,
      description: row.description,
      status: row.status,
      host,
      coHosts: joined.filter(p => p.role === 'co_host').map(toDto),
      speakers: joined.filter(p => p.role === 'speaker').map(toDto),
      speakerCount: joined.filter(p => isSpeakingRole(p.role)).length,
      listenerCount: joined.filter(p => p.role === 'listener').length,
      scheduledAt: iso(row.scheduled_at),
      startedAt: iso(row.started_at),
      endedAt: iso(row.ended_at),
      recordingEnabled: row.recording_enabled,
      viewerRole: viewerActorId ? (parts.find(p => p.actor_id === viewerActorId && p.state === 'joined')?.role ?? null) : null,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async speakingCount(roomId: string, trx?: Trx): Promise<number> {
    const db: ModulaDb | Trx = trx ?? this.db
    const row = await db.selectFrom('greenfield_audio_room_participants')
      .select(({fn}) => fn.count<number>('actor_id').as('n'))
      .where('room_id', '=', roomId).where('state', '=', 'joined')
      .where('role', 'in', ['host', 'co_host', 'speaker']).executeTakeFirst()
    return Number(row?.n ?? 0)
  }

  private async coHostCount(roomId: string, trx?: Trx): Promise<number> {
    const db: ModulaDb | Trx = trx ?? this.db
    const row = await db.selectFrom('greenfield_audio_room_participants')
      .select(({fn}) => fn.count<number>('actor_id').as('n'))
      .where('room_id', '=', roomId).where('state', '=', 'joined').where('role', '=', 'co_host').executeTakeFirst()
    return Number(row?.n ?? 0)
  }

  // ---- lifecycle -------------------------------------------------------------------

  async createRoom(actor: AudioRoomActor, rawBody: unknown, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['title', 'description', 'scheduledAt', 'recordingEnabled'])
    let title: string
    let description: string | null
    let scheduledAt: Date | null
    try {
      title = validateRoomTitle(body.title)
      description = validateRoomDescription(body.description)
      scheduledAt = parseScheduledAt(body.scheduledAt)
    } catch (error) { policyError(error) }
    if (body.recordingEnabled !== undefined && typeof body.recordingEnabled !== 'boolean') {
      throw domainError('VALIDATION_FAILED', 'recordingEnabled must be a boolean')
    }
    const recordingEnabled = body.recordingEnabled === true
    const now = new Date()
    const status: AudioRoomStatus = scheduledAt ? 'scheduled' : 'live'
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    if (status === 'live') {
      const live = await this.db.selectFrom('greenfield_audio_rooms').select('room_id')
        .where('host_actor_id', '=', actor.actorId).where('status', '=', 'live').where('deleted_at', 'is', null).executeTakeFirst()
      if (live) throw domainError('CONFLICT', 'You already have a live audio room')
    } else {
      const row = await this.db.selectFrom('greenfield_audio_rooms')
        .select(({fn}) => fn.count<number>('room_id').as('n'))
        .where('host_actor_id', '=', actor.actorId).where('status', '=', 'scheduled').where('deleted_at', 'is', null).executeTakeFirst()
      if (Number(row?.n ?? 0) >= 5) throw domainError('CONFLICT', 'You already have 5 scheduled audio rooms')
    }
    const roomId = randomUUID()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_audio_rooms').values({
        room_id: roomId, host_actor_id: actor.actorId, title, description, status,
        scheduled_at: scheduledAt, started_at: status === 'live' ? now : null, ended_at: null,
        recording_enabled: recordingEnabled, version: 1, created_at: now, updated_at: now, deleted_at: null,
      }).execute()
      await trx.insertInto('greenfield_audio_room_participants').values({
        room_id: roomId, actor_id: actor.actorId, role: 'host', state: 'joined',
        hand_raised: false, muted_by_host: false, credential_window_started_at: null,
        credential_window_count: 0, joined_at: now, left_at: null, updated_at: now,
      }).execute()
      await this.audit(trx, 'audio-room.created', {title, status}, roomId, actor.actorId, accountId, context)
      await this.publish(trx, {
        eventType: 'audio-room.created', aggregateType: 'audioRoom', aggregateId: roomId,
        actorId: actor.actorId, accountId, payload: {roomId, title, status, scheduledAt: iso(scheduledAt)}, context,
      })
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async getRoom(roomId: string, viewerActorId: string | null, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    await this.expireIfOverdue(roomId, context)
    return this.roomDto(await this.loadRoom(roomId), viewerActorId)
  }

  async listRooms(query: Record<string, unknown>, viewerActorId: string | null): Promise<{rooms: AudioRoomDto[]; nextCursor: string | null}> {
    const status = typeof query.status === 'string' ? query.status : 'live'
    if (!['live', 'scheduled', 'ended'].includes(status)) throw domainError('VALIDATION_FAILED', 'status must be live, scheduled or ended')
    const limit = Math.min(Math.max(Number(query.limit ?? 20) || 20, 1), 50)
    const cursor = decodeCursor(query.cursor)
    let qb = this.db.selectFrom('greenfield_audio_rooms').selectAll()
      .where('status', '=', status as AudioRoomStatus).where('deleted_at', 'is', null)
    // The (created_at desc, room_id desc) page stays stable when several
    // rooms share a created_at timestamp.
    if (cursor) {
      qb = qb.where(({eb, or, and}) => or([
        eb('created_at', '<', cursor.at),
        and([eb('created_at', '=', cursor.at), eb('room_id', '<', cursor.id)]),
      ]))
    }
    const rows = await qb.orderBy('created_at', 'desc').orderBy('room_id', 'desc').limit(limit + 1).execute()
    const page = rows.slice(0, limit)
    const rooms = await Promise.all(page.map(row => this.roomDto(row, viewerActorId)))
    const last = page[page.length - 1]
    const next = rows.length > limit && last ? encodeCursor(last.created_at, last.room_id) : null
    return {rooms, nextCursor: next}
  }

  async listMyRooms(actorId: string): Promise<AudioRoomDto[]> {
    const rows = await this.db.selectFrom('greenfield_audio_rooms as r')
      .innerJoin('greenfield_audio_room_participants as p', 'p.room_id', 'r.room_id')
      .selectAll('r')
      .where('p.actor_id', '=', actorId).where('p.state', '=', 'joined').where('r.deleted_at', 'is', null)
      .orderBy('r.created_at', 'desc').limit(50).execute()
    return Promise.all(rows.map(row => this.roomDto(row, actorId)))
  }

  async startRoom(actor: AudioRoomActor, roomId: string, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.host_actor_id !== actor.actorId) throw domainError('FORBIDDEN', 'Only the host can start the room')
    if (!canTransition(room.status, 'live')) throw domainError('CONFLICT', `A ${room.status} room cannot be started`)
    const otherLive = await this.db.selectFrom('greenfield_audio_rooms').select('room_id')
      .where('host_actor_id', '=', actor.actorId).where('status', '=', 'live').where('deleted_at', 'is', null).executeTakeFirst()
    if (otherLive) throw domainError('CONFLICT', 'You already have a live audio room')
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_audio_rooms')
        .set({status: 'live', started_at: now, updated_at: now, version: room.version + 1})
        .where('room_id', '=', roomId).where('status', '=', 'scheduled').execute()
      await this.audit(trx, 'audio-room.started', {}, roomId, actor.actorId, accountId, context)
      await this.publish(trx, {
        eventType: 'audio-room.started', aggregateType: 'audioRoom', aggregateId: roomId,
        actorId: actor.actorId, accountId, payload: {roomId}, context,
      })
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async endRoom(actor: AudioRoomActor, roomId: string, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    const me = await this.participantRow(roomId, actor.actorId)
    if (room.host_actor_id !== actor.actorId && me?.role !== 'co_host') {
      throw domainError('FORBIDDEN', 'Only the host or a co-host can end the room')
    }
    if (!canTransition(room.status, 'ended')) throw domainError('CONFLICT', `A ${room.status} room cannot be ended`)
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_audio_rooms')
        .set({status: 'ended', ended_at: now, updated_at: now, version: room.version + 1})
        .where('room_id', '=', roomId).where('status', '=', 'live').execute()
      await this.audit(trx, 'audio-room.ended', {endedBy: actor.actorId}, roomId, actor.actorId, accountId, context)
      await this.publish(trx, {
        eventType: 'audio-room.ended', aggregateType: 'audioRoom', aggregateId: roomId,
        actorId: actor.actorId, accountId, payload: {roomId}, context,
      })
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async cancelRoom(actor: AudioRoomActor, roomId: string): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.host_actor_id !== actor.actorId) throw domainError('FORBIDDEN', 'Only the host can cancel the room')
    if (!canTransition(room.status, 'cancelled')) throw domainError('CONFLICT', `A ${room.status} room cannot be cancelled`)
    const now = new Date()
    await this.db.updateTable('greenfield_audio_rooms')
      .set({status: 'cancelled', updated_at: now, version: room.version + 1})
      .where('room_id', '=', roomId).where('status', '=', 'scheduled').execute()
    return this.getRoom(roomId, actor.actorId)
  }

  // ---- participation ---------------------------------------------------------------

  async joinRoom(actor: AudioRoomActor, roomId: string, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    this.requireEnabled()
    await this.expireIfOverdue(roomId, context)
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Only a live room can be joined')
    if (await this.blockedBetween(this.db, actor.actorId, room.host_actor_id)) {
      throw domainError('FORBIDDEN', 'You cannot join this room')
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `audio-room-join:${roomId}:${actor.actorId}`)
      const existing = await this.participantRow(roomId, actor.actorId, trx)
      if (existing?.state === 'removed') throw domainError('FORBIDDEN', 'You were removed from this room')
      if (existing?.state === 'joined') return
      if (existing) {
        // Rejoining after leaving comes back as a listener (X model).
        await trx.updateTable('greenfield_audio_room_participants')
          .set({state: 'joined', role: 'listener', hand_raised: false, muted_by_host: false, joined_at: now, left_at: null, updated_at: now})
          .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).execute()
      } else {
        await trx.insertInto('greenfield_audio_room_participants').values({
          room_id: roomId, actor_id: actor.actorId, role: 'listener', state: 'joined',
          hand_raised: false, muted_by_host: false, credential_window_started_at: null,
          credential_window_count: 0, joined_at: now, left_at: null, updated_at: now,
        }).execute()
      }
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async leaveRoom(actor: AudioRoomActor, roomId: string, context: AudioRoomRequestContext = {}): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    const me = await this.participantRow(roomId, actor.actorId)
    if (!me || me.state !== 'joined') throw domainError('CONFLICT', 'You are not in this room')
    // The host leaving ends the room (X model).
    if (me.role === 'host' && room.status === 'live') return this.endRoom(actor, roomId, context)
    const now = new Date()
    await this.db.updateTable('greenfield_audio_room_participants')
      .set({state: 'left', hand_raised: false, left_at: now, updated_at: now})
      .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).execute()
    return this.getRoom(roomId, actor.actorId)
  }

  // ---- speaker invites + roles ------------------------------------------------------

  async inviteSpeaker(actor: AudioRoomActor, roomId: string, rawBody: unknown, context: AudioRoomRequestContext = {}): Promise<AudioRoomInviteDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['actorId', 'role'])
    const targetId = body.actorId
    const role = body.role ?? 'speaker'
    if (typeof targetId !== 'string' || !targetId) throw domainError('VALIDATION_FAILED', 'actorId is required')
    if (role !== 'speaker' && role !== 'co_host') throw domainError('VALIDATION_FAILED', 'role must be speaker or co_host')
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live' && room.status !== 'scheduled') throw domainError('CONFLICT', `Cannot invite speakers to a ${room.status} room`)
    const me = await this.participantRow(roomId, actor.actorId)
    const canInvite = room.host_actor_id === actor.actorId || me?.role === 'co_host'
    if (!canInvite) throw domainError('FORBIDDEN', 'Only the host or a co-host can invite speakers')
    if (targetId === actor.actorId) throw domainError('VALIDATION_FAILED', 'You cannot invite yourself')
    if (!(await this.actorExists(targetId))) throw domainError('NOT_FOUND', 'Actor not found')
    if (await this.blockedBetween(this.db, targetId, room.host_actor_id)) throw domainError('FORBIDDEN', 'That actor cannot be invited')
    const target = await this.participantRow(roomId, targetId)
    if (target?.state === 'joined' && isSpeakingRole(target.role)) throw domainError('CONFLICT', 'That actor is already speaking')
    const pending = await this.db.selectFrom('greenfield_audio_room_invites').select('invite_id')
      .where('room_id', '=', roomId).where('actor_id', '=', targetId).where('status', '=', 'pending').executeTakeFirst()
    if (pending) throw domainError('CONFLICT', 'That actor already has a pending invite')
    const now = new Date()
    const inviteId = randomUUID()
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_audio_room_invites').values({
        invite_id: inviteId, room_id: roomId, actor_id: targetId, invited_by_actor_id: actor.actorId,
        role: role as AudioRoomInviteRole, status: 'pending', created_at: now, updated_at: now,
      }).execute()
      await this.audit(trx, 'audio-room.speaker-invited', {invitedActorId: targetId, role}, roomId, actor.actorId, accountId, context)
      await this.publish(trx, {
        eventType: 'audio-room.speaker-invited', aggregateType: 'audioRoomInvite', aggregateId: inviteId,
        actorId: actor.actorId, accountId, payload: {roomId, inviteId, actorId: targetId, role}, context,
      })
    })
    return this.inviteDto(inviteId)
  }

  private async inviteDto(inviteId: string): Promise<AudioRoomInviteDto> {
    const row = await this.db.selectFrom('greenfield_audio_room_invites').selectAll().where('invite_id', '=', inviteId).executeTakeFirstOrThrow()
    return {
      id: row.invite_id, roomId: row.room_id, actorId: row.actor_id, invitedByActorId: row.invited_by_actor_id,
      role: row.role, status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  async listInvites(actor: AudioRoomActor, roomId: string): Promise<AudioRoomInviteDto[]> {
    const room = await this.loadRoom(roomId)
    const me = await this.participantRow(roomId, actor.actorId)
    const canSee = room.host_actor_id === actor.actorId || me?.role === 'co_host' || me?.role === 'speaker'
    if (!canSee) throw domainError('FORBIDDEN', 'Only room speakers can list invites')
    const rows = await this.db.selectFrom('greenfield_audio_room_invites').selectAll()
      .where('room_id', '=', roomId).orderBy('created_at', 'desc').limit(50).execute()
    return rows.map(row => ({
      id: row.invite_id, roomId: row.room_id, actorId: row.actor_id, invitedByActorId: row.invited_by_actor_id,
      role: row.role, status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }))
  }

  async respondInvite(actor: AudioRoomActor, roomId: string, inviteId: string, rawBody: unknown): Promise<AudioRoomDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['accept'])
    if (typeof body.accept !== 'boolean') throw domainError('VALIDATION_FAILED', 'accept must be a boolean')
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live' && room.status !== 'scheduled') throw domainError('CONFLICT', `Cannot respond to an invite for a ${room.status} room`)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `audio-room-invite:${inviteId}`)
      const invite = await trx.selectFrom('greenfield_audio_room_invites').selectAll()
        .where('invite_id', '=', inviteId).where('room_id', '=', roomId).forUpdate().executeTakeFirst()
      if (!invite || invite.actor_id !== actor.actorId) throw domainError('NOT_FOUND', 'Invite not found')
      if (invite.status !== 'pending') throw domainError('CONFLICT', 'This invite has already been answered')
      await trx.updateTable('greenfield_audio_room_invites')
        .set({status: body.accept ? 'accepted' : 'declined', updated_at: now})
        .where('invite_id', '=', inviteId).execute()
      if (!body.accept) return
      if (invite.role === 'co_host' && (await this.coHostCount(roomId, trx)) >= AUDIO_ROOM_MAX_CO_HOSTS) {
        throw domainError('CONFLICT', 'This room already has the maximum number of co-hosts')
      }
      if ((await this.speakingCount(roomId, trx)) >= AUDIO_ROOM_MAX_SPEAKERS) {
        throw domainError('CONFLICT', 'This room already has the maximum number of speakers')
      }
      const existing = await this.participantRow(roomId, actor.actorId, trx)
      if (existing) {
        await trx.updateTable('greenfield_audio_room_participants')
          .set({role: invite.role, state: 'joined', hand_raised: false, joined_at: now, left_at: null, updated_at: now})
          .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).execute()
      } else {
        await trx.insertInto('greenfield_audio_room_participants').values({
          room_id: roomId, actor_id: actor.actorId, role: invite.role, state: 'joined',
          hand_raised: false, muted_by_host: false, credential_window_started_at: null,
          credential_window_count: 0, joined_at: now, left_at: null, updated_at: now,
        }).execute()
      }
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async setRole(actor: AudioRoomActor, roomId: string, targetActorId: string, rawBody: unknown): Promise<AudioRoomDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['role'])
    const role = body.role
    if (role !== 'speaker' && role !== 'co_host' && role !== 'listener') {
      throw domainError('VALIDATION_FAILED', 'role must be speaker, co_host or listener')
    }
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Roles can only change in a live room')
    const me = await this.participantRow(roomId, actor.actorId)
    const isHost = room.host_actor_id === actor.actorId
    const isCoHost = me?.role === 'co_host'
    if (!isHost && !isCoHost) throw domainError('FORBIDDEN', 'Only the host or a co-host can change roles')
    if (targetActorId === room.host_actor_id) throw domainError('FORBIDDEN', 'The host role cannot be changed')
    const target = await this.participantRow(roomId, targetActorId)
    if (!target || target.state !== 'joined') throw domainError('NOT_FOUND', 'That actor is not in this room')
    if (target.role === 'co_host' && !isHost) throw domainError('FORBIDDEN', 'Only the host can change a co-host')
    if (role === 'co_host' && !isHost) throw domainError('FORBIDDEN', 'Only the host can promote a co-host')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await advisoryLock(trx, `audio-room-role:${roomId}:${targetActorId}`)
      if (isSpeakingRole(role as AudioRoomRole) && target.role === 'listener') {
        if (role === 'co_host' && (await this.coHostCount(roomId, trx)) >= AUDIO_ROOM_MAX_CO_HOSTS) {
          throw domainError('CONFLICT', 'This room already has the maximum number of co-hosts')
        }
        if ((await this.speakingCount(roomId, trx)) >= AUDIO_ROOM_MAX_SPEAKERS) {
          throw domainError('CONFLICT', 'This room already has the maximum number of speakers')
        }
      }
      await trx.updateTable('greenfield_audio_room_participants')
        .set({role: role as AudioRoomRole, hand_raised: false, muted_by_host: false, updated_at: now})
        .where('room_id', '=', roomId).where('actor_id', '=', targetActorId).execute()
    })
    return this.getRoom(roomId, actor.actorId)
  }

  async muteParticipant(actor: AudioRoomActor, roomId: string, targetActorId: string, rawBody: unknown): Promise<AudioRoomDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['muted'])
    if (typeof body.muted !== 'boolean') throw domainError('VALIDATION_FAILED', 'muted must be a boolean')
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Participants can only be muted in a live room')
    const me = await this.participantRow(roomId, actor.actorId)
    if (room.host_actor_id !== actor.actorId && me?.role !== 'co_host') {
      throw domainError('FORBIDDEN', 'Only the host or a co-host can mute a participant')
    }
    const target = await this.participantRow(roomId, targetActorId)
    if (!target || target.state !== 'joined' || !isSpeakingRole(target.role)) {
      throw domainError('NOT_FOUND', 'That actor is not speaking in this room')
    }
    if (targetActorId === room.host_actor_id) throw domainError('FORBIDDEN', 'The host cannot be muted')
    await this.db.updateTable('greenfield_audio_room_participants')
      .set({muted_by_host: body.muted, updated_at: new Date()})
      .where('room_id', '=', roomId).where('actor_id', '=', targetActorId).execute()
    return this.getRoom(roomId, actor.actorId)
  }

  async removeParticipant(actor: AudioRoomActor, roomId: string, targetActorId: string): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Participants can only be removed from a live room')
    const me = await this.participantRow(roomId, actor.actorId)
    if (room.host_actor_id !== actor.actorId && me?.role !== 'co_host') {
      throw domainError('FORBIDDEN', 'Only the host or a co-host can remove a participant')
    }
    const target = await this.participantRow(roomId, targetActorId)
    if (!target || target.state !== 'joined') throw domainError('NOT_FOUND', 'That actor is not in this room')
    if (targetActorId === room.host_actor_id) throw domainError('FORBIDDEN', 'The host cannot be removed')
    if (target.role === 'co_host' && room.host_actor_id !== actor.actorId) {
      throw domainError('FORBIDDEN', 'Only the host can remove a co-host')
    }
    const now = new Date()
    await this.db.updateTable('greenfield_audio_room_participants')
      .set({state: 'removed', hand_raised: false, left_at: now, updated_at: now})
      .where('room_id', '=', roomId).where('actor_id', '=', targetActorId).execute()
    return this.getRoom(roomId, actor.actorId)
  }

  async raiseHand(actor: AudioRoomActor, roomId: string, targetActorId?: string): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Hands can only be raised in a live room')
    const targetId = targetActorId ?? actor.actorId
    if (targetId !== actor.actorId) {
      const me = await this.participantRow(roomId, actor.actorId)
      if (room.host_actor_id !== actor.actorId && me?.role !== 'co_host') {
        throw domainError('FORBIDDEN', 'Only the host or a co-host can raise another hand')
      }
    }
    const target = await this.participantRow(roomId, targetId)
    if (!target || target.state !== 'joined' || target.role !== 'listener') {
      throw domainError('CONFLICT', 'Only a listening participant can raise a hand')
    }
    await this.db.updateTable('greenfield_audio_room_participants')
      .set({hand_raised: true, updated_at: new Date()})
      .where('room_id', '=', roomId).where('actor_id', '=', targetId).execute()
    return this.getRoom(roomId, actor.actorId)
  }

  async lowerHand(actor: AudioRoomActor, roomId: string, targetActorId?: string): Promise<AudioRoomDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    const targetId = targetActorId ?? actor.actorId
    if (targetId !== actor.actorId) {
      const me = await this.participantRow(roomId, actor.actorId)
      if (room.host_actor_id !== actor.actorId && me?.role !== 'co_host') {
        throw domainError('FORBIDDEN', 'Only the host or a co-host can lower another hand')
      }
    }
    const target = await this.participantRow(roomId, targetId)
    if (!target || target.state !== 'joined') throw domainError('NOT_FOUND', 'That actor is not in this room')
    await this.db.updateTable('greenfield_audio_room_participants')
      .set({hand_raised: false, updated_at: new Date()})
      .where('room_id', '=', roomId).where('actor_id', '=', targetId).execute()
    return this.getRoom(roomId, actor.actorId)
  }

  // ---- reactions -------------------------------------------------------------------

  async react(actor: AudioRoomActor, roomId: string, rawBody: unknown, context: AudioRoomRequestContext = {}): Promise<AudioRoomReactionSummaryDto> {
    this.requireEnabled()
    await this.expireIfOverdue(roomId, context)
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Reactions can only be sent to a live room')
    const body = strictBody(rawBody, ['kind'])
    if (!isReactionKind(body.kind)) throw domainError('VALIDATION_FAILED', 'kind must be a valid reaction kind')
    const me = await this.participantRow(roomId, actor.actorId)
    if (!me || me.state !== 'joined') throw domainError('FORBIDDEN', 'Only room participants can react')
    await this.db.insertInto('greenfield_audio_room_reactions').values({
      reaction_id: randomUUID(), room_id: roomId, actor_id: actor.actorId,
      kind: body.kind as AudioRoomReactionKind, created_at: new Date(),
    }).execute()
    return this.reactionSummary(roomId)
  }

  async reactionSummary(roomId: string): Promise<AudioRoomReactionSummaryDto> {
    await this.loadRoom(roomId)
    const totals: Record<AudioRoomReactionKind, number> = {love: 0, applause: 0, fire: 0, celebrate: 0, thumbs_up: 0, laugh: 0}
    const rows = await this.db.selectFrom('greenfield_audio_room_reactions')
      .select(['kind', ({fn}) => fn.count<number>('reaction_id').as('n')])
      .where('room_id', '=', roomId).groupBy('kind').execute()
    let total = 0
    for (const row of rows) {
      totals[row.kind as AudioRoomReactionKind] = Number(row.n)
      total += Number(row.n)
    }
    return {roomId, totals, total}
  }

  // ---- media plane (reuses the calls TURN + signalling hub) --------------------------

  async mediaCredentials(actor: AudioRoomActor, roomId: string): Promise<{iceServers: IceServer[]; iceTransportPolicy: 'all' | 'relay'; expiresAt: string; credentialVersion: number; ttlSeconds: number}> {
    this.requireEnabled()
    if (!this.config.turnSecret) fail('CAPABILITY_UNAVAILABLE', 'Media credentials are not configured')
    const now = new Date()
    return this.db.transaction().execute(async trx => {
      const room = await trx.selectFrom('greenfield_audio_rooms').selectAll()
        .where('room_id', '=', roomId).where('deleted_at', 'is', null).executeTakeFirst()
      if (!room) throw new AudioRoomError('NOT_FOUND', 'Audio room not found')
      if (room.status !== 'live') throw domainError('CONFLICT', 'Media credentials require a live room')
      const participant = await trx.selectFrom('greenfield_audio_room_participants').selectAll()
        .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).executeTakeFirst()
      if (!participant || participant.state !== 'joined') throw domainError('FORBIDDEN', 'Only room participants get media credentials')
      const windowOpen = participant.credential_window_started_at && now.getTime() - participant.credential_window_started_at.getTime() < 3_600_000
      const count = windowOpen ? participant.credential_window_count : 0
      if (count >= AUDIO_ROOM_CREDENTIALS_PER_HOUR) throw domainError('RATE_LIMITED', 'Too many credential requests for this room')
      await trx.updateTable('greenfield_audio_room_participants')
        .set({
          credential_window_started_at: windowOpen ? participant.credential_window_started_at : now,
          credential_window_count: count + 1,
          updated_at: now,
        })
        .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).execute()
      const creds = turnCredentials({
        secret: this.config.turnSecret!, callId: roomId, actorId: actor.actorId, sessionId: actor.sessionId, ttlSeconds: this.config.turnTtlSeconds, now,
      })
      return {
        iceServers: iceServersFor({stunUrls: this.config.stunUrls, turnUrls: this.config.turnUrls, username: creds.username, credential: creds.credential}),
        iceTransportPolicy: 'all' as const,
        expiresAt: creds.expiresAt.toISOString(),
        credentialVersion: 1,
        ttlSeconds: this.config.turnTtlSeconds,
      }
    })
  }

  async issueTicket(actor: AudioRoomActor, roomId: string, rawBody: unknown): Promise<{ticket: string; url: string; protocolVersion: number; expiresAt: string; heartbeatMs: number}> {
    this.requireEnabled()
    if (!this.config.ticketPepper) fail('CAPABILITY_UNAVAILABLE', 'Signalling tickets are not configured')
    const body = strictBody(rawBody, ['deviceId'])
    const deviceId = body.deviceId === undefined || body.deviceId === null ? null
      : typeof body.deviceId === 'string' && body.deviceId.length <= 64 ? body.deviceId : fail('VALIDATION_FAILED', 'Invalid deviceId')
    const room = await this.loadRoom(roomId)
    if (room.status !== 'live') throw domainError('CONFLICT', 'Signalling requires a live room')
    const participant = await this.participantRow(roomId, actor.actorId)
    if (!participant || participant.state !== 'joined') throw domainError('FORBIDDEN', 'Only room participants can signal')
    const now = new Date()
    const ticket = newTicket()
    const expiresAt = new Date(now.getTime() + CALL_TICKET_TTL_MS)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_audio_room_signalling_tickets').set({revoked_at: now})
        .where('room_id', '=', roomId).where('actor_id', '=', actor.actorId).where('session_id', '=', actor.sessionId)
        .where('consumed_at', 'is', null).where('revoked_at', 'is', null).execute()
      await trx.insertInto('greenfield_audio_room_signalling_tickets').values({
        ticket_id: randomUUID(), ticket_hash: hashTicket(ticket, this.config.ticketPepper!), room_id: roomId,
        actor_id: actor.actorId, session_id: actor.sessionId, device_id: deviceId, expires_at: expiresAt,
        consumed_at: null, revoked_at: null, created_at: now,
      }).execute()
    })
    const base = this.options.publicApiUrl.replace(/^http/, 'ws').replace(/\/$/, '')
    return {ticket, url: `${base}/v1/audio-rooms/${roomId}/signalling`, protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, expiresAt: expiresAt.toISOString(), heartbeatMs: CALL_SIGNALLING_HEARTBEAT_MS}
  }

  async consumeTicket(ticket: string, roomId: string): Promise<{actorId: string; sessionId: string} | null> {
    if (!this.config.ticketPepper) return null
    const hash = hashTicket(ticket, this.config.ticketPepper)
    const now = new Date()
    const row = await this.db.transaction().execute(async trx => {
      const found = await trx.selectFrom('greenfield_audio_room_signalling_tickets').selectAll()
        .where('ticket_hash', '=', hash).where('room_id', '=', roomId).forUpdate().executeTakeFirst()
      if (!found || found.consumed_at || found.revoked_at || found.expires_at <= now) return null
      await trx.updateTable('greenfield_audio_room_signalling_tickets')
        .set({consumed_at: now}).where('ticket_id', '=', found.ticket_id).execute()
      return found
    })
    if (!row) return null
    return {actorId: row.actor_id, sessionId: row.session_id}
  }

  async stillAuthorized(actorId: string, roomId: string): Promise<boolean> {
    const room = await this.db.selectFrom('greenfield_audio_rooms').select(['status'])
      .where('room_id', '=', roomId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!room || room.status !== 'live') return false
    const participant = await this.participantRow(roomId, actorId)
    return Boolean(participant && participant.state === 'joined')
  }

  async socketSnapshot(actorId: string, roomId: string): Promise<AudioRoomDto | null> {
    const room = await this.db.selectFrom('greenfield_audio_rooms').selectAll()
      .where('room_id', '=', roomId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!room) return null
    return this.roomDto(room, actorId)
  }

  // ---- recording + clips ---------------------------------------------------------------

  async startRecording(actor: AudioRoomActor, roomId: string, context: AudioRoomRequestContext = {}): Promise<AudioRoomRecordingDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.host_actor_id !== actor.actorId) throw domainError('FORBIDDEN', 'Only the host can record the room')
    if (room.status !== 'live') throw domainError('CONFLICT', 'Only a live room can be recorded')
    if (!room.recording_enabled) throw domainError('VALIDATION_FAILED', 'Recording is not enabled for this room')
    const active = await this.db.selectFrom('greenfield_audio_room_recordings').select('recording_id')
      .where('room_id', '=', roomId).where('status', '=', 'recording').executeTakeFirst()
    if (active) throw domainError('CONFLICT', 'This room is already being recorded')
    const now = new Date()
    const recordingId = randomUUID()
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_audio_room_recordings').values({
        recording_id: recordingId, room_id: roomId, status: 'recording', storage_key: null,
        duration_ms: null, size_bytes: null, started_at: now, ended_at: null, created_at: now, updated_at: now,
      }).execute()
      await this.audit(trx, 'audio-room.recording-started', {recordingId}, roomId, actor.actorId, accountId, context)
    })
    return this.recordingDto(recordingId)
  }

  private async recordingDto(recordingId: string): Promise<AudioRoomRecordingDto> {
    const row = await this.db.selectFrom('greenfield_audio_room_recordings').selectAll().where('recording_id', '=', recordingId).executeTakeFirstOrThrow()
    return {
      id: row.recording_id, roomId: row.room_id, status: row.status, storageKey: row.storage_key,
      durationMs: row.duration_ms, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
      startedAt: row.started_at.toISOString(), endedAt: iso(row.ended_at),
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  async stopRecording(actor: AudioRoomActor, roomId: string, recordingId: string): Promise<AudioRoomRecordingDto> {
    this.requireEnabled()
    const room = await this.loadRoom(roomId)
    if (room.host_actor_id !== actor.actorId) throw domainError('FORBIDDEN', 'Only the host can stop the recording')
    const now = new Date()
    const updated = await this.db.updateTable('greenfield_audio_room_recordings')
      .set({ended_at: now, updated_at: now})
      .where('recording_id', '=', recordingId).where('room_id', '=', roomId).where('status', '=', 'recording').where('ended_at', 'is', null)
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows ?? 0) !== 1) throw domainError('CONFLICT', 'No active recording to stop')
    return this.recordingDto(recordingId)
  }

  async completeRecording(actor: AudioRoomActor, roomId: string, recordingId: string, rawBody: unknown, context: AudioRoomRequestContext = {}): Promise<AudioRoomRecordingDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['storageKey', 'durationMs', 'sizeBytes', 'failed'])
    const room = await this.loadRoom(roomId)
    if (room.host_actor_id !== actor.actorId) throw domainError('FORBIDDEN', 'Only the host can complete the recording')
    const recording = await this.db.selectFrom('greenfield_audio_room_recordings').selectAll()
      .where('recording_id', '=', recordingId).where('room_id', '=', roomId).executeTakeFirst()
    if (!recording) throw domainError('NOT_FOUND', 'Recording not found')
    if (recording.status !== 'recording') throw domainError('CONFLICT', 'This recording is already finished')
    if (body.failed === true) {
      const now = new Date()
      await this.db.updateTable('greenfield_audio_room_recordings')
        .set({status: 'failed', ended_at: recording.ended_at ?? now, updated_at: now})
        .where('recording_id', '=', recordingId).execute()
      return this.recordingDto(recordingId)
    }
    if (typeof body.storageKey !== 'string' || !body.storageKey || body.storageKey.length > 512) {
      throw domainError('VALIDATION_FAILED', 'storageKey is required')
    }
    if (typeof body.durationMs !== 'number' || !Number.isInteger(body.durationMs) || body.durationMs < 0) {
      throw domainError('VALIDATION_FAILED', 'durationMs must be a non-negative integer')
    }
    if (body.sizeBytes !== undefined && (typeof body.sizeBytes !== 'number' || !Number.isInteger(body.sizeBytes) || body.sizeBytes < 0)) {
      throw domainError('VALIDATION_FAILED', 'sizeBytes must be a non-negative integer')
    }
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actor.actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_audio_room_recordings')
        .set({status: 'ready', storage_key: body.storageKey as string, duration_ms: body.durationMs as number, size_bytes: (body.sizeBytes as number | undefined) ?? null, ended_at: recording.ended_at ?? now, updated_at: now})
        .where('recording_id', '=', recordingId).execute()
      await this.audit(trx, 'audio-room.recording-ready', {recordingId}, roomId, actor.actorId, accountId, context)
      await this.publish(trx, {
        eventType: 'audio-room.recording-ready', aggregateType: 'audioRoomRecording', aggregateId: recordingId,
        actorId: actor.actorId, accountId, payload: {roomId, recordingId}, context,
      })
    })
    return this.recordingDto(recordingId)
  }

  async listRecordings(roomId: string): Promise<AudioRoomRecordingDto[]> {
    await this.loadRoom(roomId)
    const rows = await this.db.selectFrom('greenfield_audio_room_recordings').selectAll()
      .where('room_id', '=', roomId).orderBy('created_at', 'desc').limit(50).execute()
    return rows.map(row => ({
      id: row.recording_id, roomId: row.room_id, status: row.status, storageKey: row.storage_key,
      durationMs: row.duration_ms, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
      startedAt: row.started_at.toISOString(), endedAt: iso(row.ended_at),
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }))
  }

  async createClip(actor: AudioRoomActor, roomId: string, recordingId: string, rawBody: unknown): Promise<AudioRoomClipDto> {
    this.requireEnabled()
    const body = strictBody(rawBody, ['title', 'startMs', 'endMs', 'storageKey'])
    const room = await this.loadRoom(roomId)
    const me = await this.participantRow(roomId, actor.actorId)
    if (!me) throw domainError('FORBIDDEN', 'Only room participants can clip a recording')
    const recording = await this.db.selectFrom('greenfield_audio_room_recordings').selectAll()
      .where('recording_id', '=', recordingId).where('room_id', '=', roomId).executeTakeFirst()
    if (!recording) throw domainError('NOT_FOUND', 'Recording not found')
    if (recording.status !== 'ready') throw domainError('CONFLICT', 'Clips can only be made from a ready recording')
    let title: string
    let range: {startMs: number; endMs: number}
    try {
      title = validateRoomTitle(body.title)
      range = validateClipRange(body.startMs, body.endMs, recording.duration_ms)
    } catch (error) { policyError(error) }
    if (body.storageKey !== undefined && (typeof body.storageKey !== 'string' || !body.storageKey || body.storageKey.length > 512)) {
      throw domainError('VALIDATION_FAILED', 'storageKey must be text of at most 512 characters')
    }
    const now = new Date()
    const clipId = randomUUID()
    await this.db.insertInto('greenfield_audio_room_clips').values({
      clip_id: clipId, recording_id: recordingId, room_id: roomId, creator_actor_id: actor.actorId,
      title, start_ms: range.startMs, end_ms: range.endMs,
      storage_key: (body.storageKey as string | undefined) ?? null,
      status: body.storageKey ? 'ready' : 'processing', created_at: now, updated_at: now,
    }).execute()
    const row = await this.db.selectFrom('greenfield_audio_room_clips').selectAll().where('clip_id', '=', clipId).executeTakeFirstOrThrow()
    return {
      id: row.clip_id, recordingId: row.recording_id, roomId: row.room_id, creatorActorId: row.creator_actor_id,
      title: row.title, startMs: row.start_ms, endMs: row.end_ms, storageKey: row.storage_key, status: row.status,
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  async listClips(roomId: string): Promise<AudioRoomClipDto[]> {
    await this.loadRoom(roomId)
    const rows = await this.db.selectFrom('greenfield_audio_room_clips').selectAll()
      .where('room_id', '=', roomId).orderBy('created_at', 'desc').limit(50).execute()
    return rows.map(row => ({
      id: row.clip_id, recordingId: row.recording_id, roomId: row.room_id, creatorActorId: row.creator_actor_id,
      title: row.title, startMs: row.start_ms, endMs: row.end_ms, storageKey: row.storage_key, status: row.status,
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }))
  }
}
