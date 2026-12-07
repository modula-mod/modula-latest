import type {FastifyInstance} from 'fastify'

import type {LiveConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {LIVE_TOKEN_TTL_MS, roomNameFor} from '../domains/live/policy.js'
import {LiveError, LiveService, type LiveActor} from '../domains/live/service.js'
import type {MessagingRealtimeHub} from '../domains/messaging/realtime-hub.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

const STREAM_ID = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const streamParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: STREAM_ID}}}}
const chatParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['id', 'messageId'], properties: {id: STREAM_ID, messageId: STREAM_ID}}}}
const moderatorParams = {schema: {params: {type: 'object', additionalProperties: false, required: ['id', 'actorId'], properties: {id: STREAM_ID, actorId: {type: 'string', minLength: 1, maxLength: 128}}}}}

/** Capability block advertised in GET /v1/live/capabilities. Off unless fully configured. */
export function liveCapabilities(config: LiveConfig) {
  return {
    enabled: config.enabled,
    maxDurationMinutes: config.maxDurationMinutes,
    maxCoHosts: 3,
    minFollowers: config.minFollowers,
    minAge: config.minAge,
    maxViewers: config.maxViewers,
    ingestModes: ['livekit'] as const,
    livekitUrl: config.livekitUrl,
  }
}

function sendLiveError(reply: any, error: unknown, requestId: string, fallback: string) {
  if (error instanceof LiveError) {
    const details: Record<string, unknown> = {}
    if (error.reason) details.reason = error.reason
    if (error.details.followers !== undefined) details.followers = error.details.followers
    if (error.details.minFollowers !== undefined) details.minFollowers = error.details.minFollowers
    if (error.details.keyword !== undefined) details.keyword = error.details.keyword
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details, retryable: error.code === 'RATE_LIMITED' || error.code === 'CAPABILITY_UNAVAILABLE',
    }))
  }
  const code = (error as any)?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'CONFLICT') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, (error as any).message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

/**
 * P1 LIVE streaming (DESIGN.md): lifecycle, tokens, presence, chat,
 * reactions and host moderation under /v1/live/*. The media plane is a
 * self-hosted LiveKit SFU; this file owns HTTP only — LiveKit owns media
 * signalling, the LiveService owns identity and state.
 *
 * Live socket events reuse the messaging realtime hub (same pattern as
 * calls): events carry ids + small state only; clients refetch through
 * REST. Single-instance caveat documented on the hub applies here too.
 * There is no separate live socket in v1.
 *
 * Gifts are NOT here: POST /v1/live/streams/:id/gifts belongs to P2.
 */
export async function registerLiveRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {
    config: LiveConfig
    feedConfig: Record<string, any>
    writeConfig: Record<string, any>
    messagingHub: MessagingRealtimeHub
    /** Shared instance (also handed to FeedService for the Discover shelf). */
    live?: LiveService
  },
): Promise<{live: LiveService}> {
  const live = options.live ?? new LiveService(db, options.config)
  const {feedConfig, writeConfig, messagingHub} = options
  const read = (extra: Record<string, any> = {}) => ({...feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...writeConfig, ...extra})
  const actorOf = (auth: {actorId: string; sessionId: string; accountId: string}): LiveActor => ({actorId: auth.actorId, sessionId: auth.sessionId, accountId: auth.accountId})

  if (!live.enabled) {
    app.log.info({reason: options.config.disabledReason}, 'live streaming disabled')
  }

  // ---- socket fan-out ---------------------------------------------------------
  // Viewers are fanned out from fresh heartbeats (last 60 s). Viewer-count
  // updates are throttled to at most one per second per stream.

  const lastViewersPublishAt = new Map<string, number>()

  const publishToViewers = async (log: any, streamId: string, event: Parameters<MessagingRealtimeHub['publish']>[1], hostActorId?: string) => {
    try {
      const viewers = await live.recentViewerActorIds(streamId)
      const targets = hostActorId ? [...viewers, hostActorId] : viewers
      messagingHub.publish(targets, event)
    } catch (error) {
      log.warn({error: (error as any)?.message, streamId}, 'live publish failed')
    }
  }

  const publishViewersUpdated = async (log: any, streamId: string, viewerCount: number, peakViewers: number, hostActorId?: string) => {
    const now = Date.now()
    if (now - (lastViewersPublishAt.get(streamId) ?? 0) < 1_000) return
    lastViewersPublishAt.set(streamId, now)
    await publishToViewers(log, streamId, {type: 'live.viewers.updated', streamId, viewerCount, peakViewers, at: new Date().toISOString()}, hostActorId)
  }

  // ---- capabilities ------------------------------------------------------------

  app.get('/v1/live/capabilities', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    return reply.send(successEnvelope({live: live.capabilities()}, request.id))
  })

  // ---- streams: lifecycle --------------------------------------------------------

  app.post('/v1/live/streams', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const stream = await live.createStream(actorOf(auth), request.body)
      return reply.code(201).send(successEnvelope({stream}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to create live stream')
    }
  })

  app.get('/v1/live/streams', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const result = await live.listStreams(actorOf(auth), (request.query ?? {}) as Record<string, unknown>)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to list live streams')
    }
  })

  app.get('/v1/live/streams/:id', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope({stream: await live.getStream(actorOf(auth), id)}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to load live stream')
    }
  })

  app.patch('/v1/live/streams/:id', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope({stream: await live.updateStream(actorOf(auth), id, request.body)}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to update live stream')
    }
  })

  app.post('/v1/live/streams/:id/go-live', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const stream = await live.goLive(actorOf(auth), id, request.body)
      // Follower notification is fanned out by the worker from the
      // live.started outbox event (in-app notification + push); the socket
      // has no followers to reach yet — the host is the only one here.
      void messagingHub.publish([auth.actorId], {type: 'live.started', streamId: id, hostActorId: auth.actorId, at: new Date().toISOString()})
      return reply.send(successEnvelope({stream}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to go live')
    }
  })

  app.post('/v1/live/streams/:id/end', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const stream = await live.endStream(actorOf(auth), id, request.body)
      await publishToViewers(request.log, id, {type: 'live.ended', streamId: id, at: new Date().toISOString()}, auth.actorId)
      return reply.send(successEnvelope({stream}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to end live stream')
    }
  })

  app.post('/v1/live/streams/:id/cancel', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope({stream: await live.cancelStream(actorOf(auth), id)}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to cancel live stream')
    }
  })

  // ---- tokens -------------------------------------------------------------------

  app.post('/v1/live/streams/:id/token', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      reply.header('cache-control', 'no-store')
      const token = await live.mintToken(actorOf(auth), id, request.body)
      return reply.send(successEnvelope({token, room: roomNameFor(id), tokenTtlMs: LIVE_TOKEN_TTL_MS}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to mint live token')
    }
  })

  // ---- viewers: join / leave / heartbeat ----------------------------------------

  app.post('/v1/live/streams/:id/join', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const presence = await live.join(actorOf(auth), id)
      await publishViewersUpdated(request.log, id, presence.viewerCount, presence.peakViewers)
      return reply.send(successEnvelope({presence}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to join live stream')
    }
  })

  app.post('/v1/live/streams/:id/leave', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const presence = await live.leave(actorOf(auth), id)
      await publishViewersUpdated(request.log, id, presence.viewerCount, 0)
      return reply.send(successEnvelope({presence}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to leave live stream')
    }
  })

  app.post('/v1/live/streams/:id/heartbeat', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const presence = await live.heartbeat(actorOf(auth), id)
      await publishViewersUpdated(request.log, id, presence.viewerCount, presence.peakViewers)
      return reply.send(successEnvelope({presence}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to heartbeat live stream')
    }
  })

  app.get('/v1/live/streams/:id/viewers', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.listViewers(actorOf(auth), id, (request.query ?? {}) as Record<string, unknown>), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to list live viewers')
    }
  })

  // ---- live chat ------------------------------------------------------------------

  app.post('/v1/live/streams/:id/chat', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const message = await live.sendChat(actorOf(auth), id, request.body)
      await publishToViewers(request.log, id, {type: 'live.chat.created', streamId: id, messageId: message.id, actorId: auth.actorId, at: message.createdAt})
      return reply.code(201).send(successEnvelope({message}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to send live chat message')
    }
  })

  app.get('/v1/live/streams/:id/chat', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.listChat(actorOf(auth), id, (request.query ?? {}) as Record<string, unknown>), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to load live chat')
    }
  })

  app.delete('/v1/live/streams/:id/chat/:messageId', write(chatParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      const result = await live.deleteChat(actorOf(auth), id, messageId)
      await publishToViewers(request.log, id, {type: 'live.chat.deleted', streamId: id, messageId, at: new Date().toISOString()})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to delete live chat message')
    }
  })

  // ---- reactions (aggregated) ------------------------------------------------------

  app.post('/v1/live/streams/:id/reactions', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const reaction = await live.sendReaction(actorOf(auth), id, request.body)
      await publishToViewers(request.log, id, {type: 'live.reaction.burst', streamId: id, emoji: reaction.emoji, count: reaction.burstCount, total: reaction.total, at: new Date().toISOString()})
      return reply.send(successEnvelope({reaction}, request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to send live reaction')
    }
  })

  app.get('/v1/live/streams/:id/reactions', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.listReactions(actorOf(auth), id), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to load live reactions')
    }
  })

  // ---- host moderation ----------------------------------------------------------------

  app.get('/v1/live/streams/:id/moderators', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.listModerators(actorOf(auth), id), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to list live moderators')
    }
  })

  app.post('/v1/live/streams/:id/moderators', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.code(201).send(successEnvelope(await live.addModerator(actorOf(auth), id, request.body), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to add live moderator')
    }
  })

  app.delete('/v1/live/streams/:id/moderators/:actorId', write(moderatorParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, actorId} = request.params as {id: string; actorId: string}
    try {
      return reply.send(successEnvelope(await live.removeModerator(actorOf(auth), id, actorId), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to remove live moderator')
    }
  })

  app.post('/v1/live/streams/:id/mute', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.mute(actorOf(auth), id, request.body), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to mute live viewer')
    }
  })

  app.post('/v1/live/streams/:id/ban', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.ban(actorOf(auth), id, request.body), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to ban live viewer')
    }
  })

  app.post('/v1/live/streams/:id/unban', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const input = (request.body ?? {}) as Record<string, unknown>
      if (typeof input.actorId !== 'string' || !input.actorId) {
        return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'actorId is required', request.id))
      }
      return reply.send(successEnvelope(await live.unban(actorOf(auth), id, input.actorId), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to unban live viewer')
    }
  })

  app.get('/v1/live/streams/:id/keyword-filters', read(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.listKeywordFilters(actorOf(auth), id), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to list live keyword filters')
    }
  })

  app.post('/v1/live/streams/:id/keyword-filters', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await live.setKeywordFilters(actorOf(auth), id, request.body), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to set live keyword filters')
    }
  })

  app.post('/v1/live/streams/:id/report', write(streamParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.code(201).send(successEnvelope(await live.report(actorOf(auth), id, request.body), request.id))
    } catch (error) {
      return sendLiveError(reply, error, request.id, 'Unable to report live stream')
    }
  })

  return {live}
}
