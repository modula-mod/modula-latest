import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {GifService} from '../domains/gifs/service.js'
import {ThoughtService} from '../domains/thoughts/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

function sendError(reply: FastifyReply, code: any, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId, details ? {details} : undefined))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (
    [
      'VALIDATION_FAILED',
      'NOT_FOUND',
      'FORBIDDEN',
      'CONFLICT',
      'UNAUTHENTICATED',
      'CAPABILITY_DISABLED',
      // A thought reply into an encrypted conversation is refused by the
      // messaging primitive; the client needs that exact code, not a 500.
      'CONVERSATION_ENCRYPTED',
    ].includes(code ?? '')
  ) {
    const details = (error as {details?: Record<string, unknown>})?.details
    return sendError(reply, code, (error as Error).message || fallback, requestId, details)
  }
  reply.log?.error?.({requestId, error}, fallback)
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

/**
 * Optional-auth routes treat a missing Authorization header as anonymous,
 * but a header that does not resolve to a live session is rejected, the
 * same rule as the stories rail.
 */
function rejectUnresolvedAuthorization(request: FastifyRequest, reply: FastifyReply): boolean {
  const header = request.headers?.authorization
  const present = typeof header === 'string' && header.trim().length > 0
  if (present && !request.auth) {
    sendError(reply, 'UNAUTHENTICATED', 'Authentication required', request.id)
    return true
  }
  return false
}

function rejectUnknownQuery(request: FastifyRequest, reply: FastifyReply, allowed: readonly string[]): boolean {
  const permitted = new Set(allowed)
  const unknown = Object.keys((request.query ?? {}) as Record<string, unknown>).filter(key => !permitted.has(key))
  if (unknown.length > 0) {
    sendError(reply, 'VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id)
    return true
  }
  return false
}

/**
 * Thoughts routes (provisional migration 188). The actor always comes
 * from the session; no route reads an acting-as header or a client
 * supplied owner. Writes use the standing social scopes: post:create
 * for the caller's own thought, post:engage for reactions and replies.
 */
export async function registerThoughtsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const gifs = new GifService()
  const thoughts = new ThoughtService(db, {
    teenSafety: config.teenSafety,
    gifConfigured: () => gifs.configured,
  })
  const {feedConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }

  app.get('/v1/thoughts/capabilities', feedConfig, async (request, reply) => {
    if (rejectUnresolvedAuthorization(request, reply)) return reply
    return reply.send(successEnvelope(thoughts.capabilities(), request.id))
  })

  app.get('/v1/me/thought', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await thoughts.getMine(auth.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load thought')
    }
  })

  app.put('/v1/me/thought', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await thoughts.put(auth.actorId, request.body, request.id), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to save thought')
    }
  })

  app.patch('/v1/me/thought', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await thoughts.patch(auth.actorId, request.body, request.id), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to edit thought')
    }
  })

  app.delete('/v1/me/thought', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await thoughts.remove(auth.actorId, request.id), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to delete thought')
    }
  })

  app.get('/v1/thoughts', feedConfig, async (request, reply) => {
    if (rejectUnresolvedAuthorization(request, reply)) return reply
    if (rejectUnknownQuery(request, reply, ['actorIds'])) return reply
    const query = (request.query ?? {}) as {actorIds?: unknown}
    try {
      return reply.send(
        successEnvelope(await thoughts.listForActors(request.auth?.actorId ?? null, query.actorIds), request.id),
      )
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load thoughts')
    }
  })

  app.get('/v1/thoughts/rail', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (rejectUnknownQuery(request, reply, ['limit'])) return reply
    const query = (request.query ?? {}) as {limit?: unknown}
    try {
      return reply.send(successEnvelope(await thoughts.rail(auth.actorId, query.limit), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load thought rail')
    }
  })

  app.put('/v1/thoughts/:thoughtId/reaction', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {thoughtId} = request.params as {thoughtId: string}
    try {
      return reply.send(
        successEnvelope(await thoughts.react(auth.actorId, thoughtId, request.body, request.id), request.id),
      )
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to react to thought')
    }
  })

  app.delete('/v1/thoughts/:thoughtId/reaction', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {thoughtId} = request.params as {thoughtId: string}
    try {
      return reply.send(successEnvelope(await thoughts.removeReaction(auth.actorId, thoughtId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to remove thought reaction')
    }
  })

  app.get('/v1/thoughts/:thoughtId/reactions', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {thoughtId} = request.params as {thoughtId: string}
    try {
      return reply.send(successEnvelope(await thoughts.listReactions(auth.actorId, thoughtId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load thought reactions')
    }
  })

  app.post('/v1/thoughts/:thoughtId/replies', writeConfig, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {thoughtId} = request.params as {thoughtId: string}
    try {
      const delivered = await thoughts.reply(auth.actorId, thoughtId, request.body, request.id)
      return reply.code(delivered.created ? 201 : 200).send(successEnvelope(delivered, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to reply to thought')
    }
  })
}
