import type {FastifyInstance} from 'fastify'

import type {CallsConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {
  CALL_SIGNALLING_AUTH_RECHECK_MS,
  CALL_SIGNALLING_HEARTBEAT_MS,
  CALL_SIGNALLING_PROTOCOL_VERSION,
  CALL_SIGNALLING_STALE_MS,
  CALL_TICKET_TTL_MS,
} from '../domains/calls/policy.js'
import {CallSignallingHub, FrameRateLimiter, isRelayType, parseClientFrame} from '../domains/calls/signalling-hub.js'
import {AudioRoomError, AudioRoomsService, type AudioRoomActor} from '../domains/audio-rooms/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

const ROOM_ID = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const roomParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['roomId'], properties: {roomId: ROOM_ID}}}}
const inviteParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['roomId', 'inviteId'], properties: {roomId: ROOM_ID, inviteId: ROOM_ID}}}}
const participantParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['roomId', 'actorId'], properties: {roomId: ROOM_ID, actorId: {type: 'string', minLength: 1, maxLength: 128}}}}}

function sendRoomError(reply: any, error: unknown, requestId: string, fallback: string) {
  if (error instanceof AudioRoomError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details: error.reason ? {reason: error.reason} : {},
      retryable: error.code === 'RATE_LIMITED' || error.code === 'CAPABILITY_UNAVAILABLE',
    }))
  }
  const code = (error as any)?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'CONFLICT' || code === 'UNAUTHENTICATED') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, (error as any).message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

function bearer(header: unknown): string | null {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null
  return header.slice('Bearer '.length).trim() || null
}

/**
 * Live audio rooms (P5, X Spaces model; migration 144).
 *
 * HTTP is the command and recovery boundary; the per-room WebSocket
 * reuses the shared calls signalling hub for SDP/ICE relay between the
 * speaking peers (host + co-hosts + speakers, at most 13). Listeners are
 * receive-only on the socket. TURN credentials come from the calls TURN
 * config, audio-only. No ticketing, no gifts: ticketed rooms come later,
 * after P2.
 */
export async function registerAudioRoomsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {
    config: CallsConfig
    feedConfig: Record<string, any>
    writeConfig: Record<string, any>
    publicApiUrl: string
    signalling: CallSignallingHub
  },
): Promise<{rooms: AudioRoomsService}> {
  const rooms = new AudioRoomsService(db, options.config, {publicApiUrl: options.publicApiUrl})
  const {signalling} = options
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const actorOf = (auth: {actorId: string; sessionId: string; accountId: string}): AudioRoomActor => ({actorId: auth.actorId, sessionId: auth.sessionId, accountId: auth.accountId})
  const ctx = (request: any) => ({requestId: request.id, correlationId: request.id})

  /** Fan a fresh room snapshot out to every signalling peer in the room. */
  const broadcastRoom = async (roomId: string, type = 'audio-room.snapshot') => {
    try {
      const snapshot = await rooms.socketSnapshot('', roomId)
      if (!snapshot) return
      signalling.broadcast(roomId, () => ({type, payload: {room: snapshot}}))
    } catch (error) {
      app.log.warn({error: (error as any)?.message, roomId}, 'audio room broadcast failed')
    }
  }
  const closeRoomSockets = (roomId: string) => {
    try { signalling.closeCall(roomId, 1000, 'Room ended') } catch { /* already closed */ }
  }

  app.get('/v1/audio-rooms/capabilities', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    return reply.send(successEnvelope({capabilities: rooms.capabilities()}, request.id))
  })

  app.post('/v1/audio-rooms', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const created = await rooms.createRoom(actorOf(auth), request.body, ctx(request))
      return reply.code(201).send(successEnvelope({room: created}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to create audio room')
    }
  })

  app.get('/v1/audio-rooms', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const listed = await rooms.listRooms((request.query ?? {}) as Record<string, unknown>, auth.actorId)
      return reply.send(successEnvelope(listed, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to list audio rooms')
    }
  })

  app.get('/v1/me/audio-rooms', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const mine = await rooms.listMyRooms(auth.actorId)
      return reply.send(successEnvelope({rooms: mine}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to list your audio rooms')
    }
  })

  app.get('/v1/audio-rooms/:roomId', read(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      return reply.send(successEnvelope({room: await rooms.getRoom(roomId, auth.actorId, ctx(request))}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to load audio room')
    }
  })

  for (const command of ['start', 'end', 'cancel'] as const) {
    app.post(`/v1/audio-rooms/:roomId/${command}`, write(roomParams), async (request, reply) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const {roomId} = request.params as {roomId: string}
        const room = command === 'start'
          ? await rooms.startRoom(actorOf(auth), roomId, ctx(request))
          : command === 'end'
            ? await rooms.endRoom(actorOf(auth), roomId, ctx(request))
            : await rooms.cancelRoom(actorOf(auth), roomId)
        if (command === 'end') closeRoomSockets(roomId)
        else void broadcastRoom(roomId)
        return reply.send(successEnvelope({room}, request.id))
      } catch (error) {
        return sendRoomError(reply, error, request.id, `Unable to ${command} audio room`)
      }
    })
  }

  app.post('/v1/audio-rooms/:roomId/join', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const room = await rooms.joinRoom(actorOf(auth), roomId, ctx(request))
      void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to join audio room')
    }
  })

  app.post('/v1/audio-rooms/:roomId/leave', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const room = await rooms.leaveRoom(actorOf(auth), roomId, ctx(request))
      if (room.status === 'ended') closeRoomSockets(roomId)
      else void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to leave audio room')
    }
  })

  // ---- speaker invites -----------------------------------------------------------

  app.post('/v1/audio-rooms/:roomId/invites', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const invite = await rooms.inviteSpeaker(actorOf(auth), roomId, request.body, ctx(request))
      return reply.code(201).send(successEnvelope({invite}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to invite speaker')
    }
  })

  app.get('/v1/audio-rooms/:roomId/invites', read(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const invites = await rooms.listInvites(actorOf(auth), roomId)
      return reply.send(successEnvelope({invites}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to list invites')
    }
  })

  app.post('/v1/audio-rooms/:roomId/invites/:inviteId/respond', write(inviteParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, inviteId} = request.params as {roomId: string; inviteId: string}
      const room = await rooms.respondInvite(actorOf(auth), roomId, inviteId, request.body)
      void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to respond to invite')
    }
  })

  // ---- roles, mute, remove, hand-raise --------------------------------------------

  app.post('/v1/audio-rooms/:roomId/participants/:actorId/role', write(participantParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, actorId} = request.params as {roomId: string; actorId: string}
      const room = await rooms.setRole(actorOf(auth), roomId, actorId, request.body)
      void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to change role')
    }
  })

  app.post('/v1/audio-rooms/:roomId/participants/:actorId/mute', write(participantParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, actorId} = request.params as {roomId: string; actorId: string}
      const room = await rooms.muteParticipant(actorOf(auth), roomId, actorId, request.body)
      void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to mute participant')
    }
  })

  app.post('/v1/audio-rooms/:roomId/participants/:actorId/remove', write(participantParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, actorId} = request.params as {roomId: string; actorId: string}
      const room = await rooms.removeParticipant(actorOf(auth), roomId, actorId)
      void broadcastRoom(roomId)
      return reply.send(successEnvelope({room}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to remove participant')
    }
  })

  for (const action of ['hand-raise', 'hand-lower'] as const) {
    app.post(`/v1/audio-rooms/:roomId/${action}`, write(roomParams), async (request, reply) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const {roomId} = request.params as {roomId: string}
        const body = (request.body ?? {}) as {actorId?: string}
        const room = action === 'hand-raise'
          ? await rooms.raiseHand(actorOf(auth), roomId, typeof body.actorId === 'string' ? body.actorId : undefined)
          : await rooms.lowerHand(actorOf(auth), roomId, typeof body.actorId === 'string' ? body.actorId : undefined)
        void broadcastRoom(roomId)
        return reply.send(successEnvelope({room}, request.id))
      } catch (error) {
        return sendRoomError(reply, error, request.id, `Unable to ${action} hand`)
      }
    })
  }

  // ---- reactions -------------------------------------------------------------------

  app.post('/v1/audio-rooms/:roomId/reactions', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const summary = await rooms.react(actorOf(auth), roomId, request.body, ctx(request))
      return reply.code(201).send(successEnvelope({reactions: summary}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to send reaction')
    }
  })

  app.get('/v1/audio-rooms/:roomId/reactions', read(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const summary = await rooms.reactionSummary(roomId)
      return reply.send(successEnvelope({reactions: summary}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to load reactions')
    }
  })

  // ---- media plane: TURN credentials + signalling ticket -----------------------------

  app.post('/v1/audio-rooms/:roomId/media-credentials', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const body = request.body
      if (body !== undefined && body !== null && (typeof body !== 'object' || Object.keys(body as object).length > 0)) {
        throw new AudioRoomError('VALIDATION_FAILED', 'This route takes no body fields')
      }
      reply.header('cache-control', 'no-store')
      return reply.send(successEnvelope(await rooms.mediaCredentials(actorOf(auth), roomId), request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to issue media credentials')
    }
  })

  app.post('/v1/audio-rooms/:roomId/signalling-ticket', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      return reply.code(201).send(successEnvelope(await rooms.issueTicket(actorOf(auth), roomId, request.body), request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to issue signalling ticket')
    }
  })

  // ---- signalling socket (shared calls hub, room-scoped tickets) ----------------------

  const bindings = new WeakMap<object, {actorId: string; sessionId: string}>()
  app.get('/v1/audio-rooms/:roomId/signalling', {
    ...read(roomParams),
    websocket: true,
    preHandler: async (request: any, reply: any) => {
      const {roomId} = request.params as {roomId: string}
      const ticket = bearer(request.headers.authorization)
      const binding = ticket ? await rooms.consumeTicket(ticket, roomId).catch(() => null) : null
      if (!binding) {
        return reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'A valid signalling ticket is required', request.id))
      }
      bindings.set(request, binding)
    },
  } as any, async (socket: any, request: any) => {
    const binding = bindings.get(request)
    const {roomId} = request.params as {roomId: string}
    if (!binding) { socket.close(4401, 'Authentication required'); return }
    const {actorId, sessionId} = binding
    const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame))
    const leave = signalling.join(roomId, {actorId, sessionId, send, close: (code, reason) => socket.close(code, reason)})
    const limiter = new FrameRateLimiter()
    let lastFrameAt = Date.now()
    let closed = false
    const errorFrame = (code: string, messageId?: string) => send({
      protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, type: 'error', roomId, sentAt: new Date().toISOString(),
      payload: {code, messageId: messageId ?? null, retryable: false},
    })
    const ack = (messageId: string, extra: Record<string, unknown> = {}) => send({
      protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, type: 'server.ack', roomId, sentAt: new Date().toISOString(),
      payload: {messageId, ...extra},
    })
    const stale = setInterval(() => {
      if (Date.now() - lastFrameAt > CALL_SIGNALLING_STALE_MS) socket.close(4408, 'Signalling heartbeat expired')
    }, CALL_SIGNALLING_HEARTBEAT_MS)
    const recheck = setInterval(() => {
      rooms.stillAuthorized(actorId, roomId)
        .then(ok => { if (!ok) socket.close(4403, 'Room no longer authorized') })
        .catch(() => undefined)
    }, CALL_SIGNALLING_AUTH_RECHECK_MS)
    stale.unref(); recheck.unref()
    socket.on('close', () => {
      if (closed) return
      closed = true
      clearInterval(stale); clearInterval(recheck); leave()
    })

    const snapshot = await rooms.socketSnapshot(actorId, roomId)
    send({
      protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, type: 'server.ready', roomId, sentAt: new Date().toISOString(),
      payload: {actorId, heartbeatMs: CALL_SIGNALLING_HEARTBEAT_MS, ticketTtlMs: CALL_TICKET_TTL_MS, room: snapshot},
    })

    socket.on('message', async (raw: Buffer) => {
      lastFrameAt = Date.now()
      if (!limiter.take()) { socket.close(4429, 'Too many frames'); return }
      const frame = parseClientFrame(raw, roomId)
      if ('error' in frame) { errorFrame(frame.error); return }
      if (frame.type === 'ping') {
        send({protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, type: 'pong', roomId, sentAt: new Date().toISOString(), payload: {serverTime: new Date().toISOString()}})
        return
      }
      if (!signalling.firstSeen(roomId, actorId, frame.messageId)) { ack(frame.messageId, {duplicate: true}); return }
      try {
        const current = await rooms.socketSnapshot(actorId, roomId)
        if (!current || current.status !== 'live') { errorFrame('ROOM_NOT_LIVE', frame.messageId); return }
        if (frame.type === 'client.ready') {
          send({protocolVersion: CALL_SIGNALLING_PROTOCOL_VERSION, type: 'audio-room.snapshot', roomId, sentAt: new Date().toISOString(),
            payload: {room: current}})
          return
        }
        if (!isRelayType(frame.type)) { errorFrame('UNSUPPORTED_FRAME', frame.messageId); return }
        // Only speaking peers signal; listeners are receive-only. Mesh pairs
        // are addressed: every offer/answer/candidate names its target.
        const mine = [...current.coHosts, ...current.speakers].find(p => p.id === actorId)
        const isHost = current.host.id === actorId
        if (!isHost && !mine) { errorFrame('ROOM_NOT_SPEAKING', frame.messageId); return }
        if (!frame.targetActorId) { errorFrame('INVALID_PAYLOAD', frame.messageId); return }
        const target = [current.host, ...current.coHosts, ...current.speakers].find(p => p.id === frame.targetActorId)
        if (!target) { errorFrame('INVALID_PAYLOAD', frame.messageId); return }
        if (frame.type === 'signal.offer') {
          if (!signalling.offerOwner(roomId, frame.negotiationId!, actorId)) { errorFrame('SIGNALLING_GLARE', frame.messageId); return }
        }
        if (frame.type === 'signal.ice_candidate' && !signalling.allowCandidate(roomId, actorId, frame.negotiationId!)) {
          errorFrame('TOO_MANY_CANDIDATES', frame.messageId); return
        }
        ack(frame.messageId, {relayed: signalling.relay(roomId, actorId, frame, frame.targetActorId ?? undefined) > 0})
      } catch {
        errorFrame('SERVER_ERROR', frame.messageId)
      }
    })
  })

  // ---- recording + clips -----------------------------------------------------------------

  app.post('/v1/audio-rooms/:roomId/recordings/start', write(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const recording = await rooms.startRecording(actorOf(auth), roomId, ctx(request))
      return reply.code(201).send(successEnvelope({recording}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to start recording')
    }
  })

  app.post('/v1/audio-rooms/:roomId/recordings/:recordingId/stop', write({schema: {params: {type: 'object', additionalProperties: false, required: ['roomId', 'recordingId'], properties: {roomId: ROOM_ID, recordingId: ROOM_ID}}}}), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, recordingId} = request.params as {roomId: string; recordingId: string}
      const recording = await rooms.stopRecording(actorOf(auth), roomId, recordingId)
      return reply.send(successEnvelope({recording}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to stop recording')
    }
  })

  app.post('/v1/audio-rooms/:roomId/recordings/:recordingId/complete', write({schema: {params: {type: 'object', additionalProperties: false, required: ['roomId', 'recordingId'], properties: {roomId: ROOM_ID, recordingId: ROOM_ID}}}}), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, recordingId} = request.params as {roomId: string; recordingId: string}
      const recording = await rooms.completeRecording(actorOf(auth), roomId, recordingId, request.body, ctx(request))
      return reply.send(successEnvelope({recording}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to complete recording')
    }
  })

  app.get('/v1/audio-rooms/:roomId/recordings', read(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const recordings = await rooms.listRecordings(roomId)
      return reply.send(successEnvelope({recordings}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to list recordings')
    }
  })

  app.post('/v1/audio-rooms/:roomId/recordings/:recordingId/clips', write({schema: {params: {type: 'object', additionalProperties: false, required: ['roomId', 'recordingId'], properties: {roomId: ROOM_ID, recordingId: ROOM_ID}}}}), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {roomId, recordingId} = request.params as {roomId: string; recordingId: string}
      const clip = await rooms.createClip(actorOf(auth), roomId, recordingId, request.body)
      return reply.code(201).send(successEnvelope({clip}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to create clip')
    }
  })

  app.get('/v1/audio-rooms/:roomId/clips', read(roomParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {roomId} = request.params as {roomId: string}
      const clips = await rooms.listClips(roomId)
      return reply.send(successEnvelope({clips}, request.id))
    } catch (error) {
      return sendRoomError(reply, error, request.id, 'Unable to list clips')
    }
  })

  return {rooms}
}
