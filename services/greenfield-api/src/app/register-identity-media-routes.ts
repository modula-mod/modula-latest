import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {IdentityMediaService} from '../domains/profiles/identity-media.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit} from '../transport/pagination.js'

function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code)) {
    return sendError(reply, code, error.message ?? fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

/**
 * Identity media (188): picture/cover history for the Pictures tab, with
 * reactions, flat comments and saves on the item itself -- never a post.
 *
 * Binding a picture stays on POST /v1/profiles/me/{avatar,cover} (now
 * with altText, GIF and short video); DELETE on those routes unsets the
 * current picture and keeps the history. Reads carry the viewer's own
 * reaction/save state when signed in and inherit the profile's viewer
 * rule and blocks, signed out included, exactly as the profile read
 * does. Reporting is the existing POST /v1/reports with
 * targetType 'profile_media'. Comment notifications are out of v1.
 *
 * Each handler calls requireCapability inline so the Atlas static
 * analysis records the authenticated routes with their capability.
 */
export async function registerIdentityMediaRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: Record<string, unknown>; feedConfig: Record<string, unknown>; writeConfig: Record<string, unknown>; mutationsAllowed: boolean},
): Promise<void> {
  const media = new IdentityMediaService(db, config.publicApiUrl)
  const {profileConfig, feedConfig, writeConfig, mutationsAllowed} = options
  const viewer = (request: any) => ({
    actorId: request.auth?.actorId ?? null,
    accountId: request.auth?.accountId ?? null,
  })

  app.get('/v1/profiles/:profileId/identity-media', profileConfig, async (request, reply) => {
    try {
      const {profileId} = request.params as {profileId: string}
      const query = request.query as Record<string, unknown>
      const page = await media.list(profileId, viewer(request), {
        kind: typeof query.kind === 'string' ? query.kind : query.kind === undefined ? null : 'invalid',
        limit: parseLimit(query.limit),
        cursor: decodeCursor(query.cursor),
      })
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load identity media')
    }
  })

  app.post('/v1/profiles/me/identity-media/:itemId/current', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'profile:update')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      const item = await media.setCurrent(auth.actorId, auth.accountId, itemId,
        {requestId: request.id, correlationId: request.id})
      return reply.send(successEnvelope(item, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to make identity media current')
    }
  })

  app.delete('/v1/profiles/me/identity-media/:itemId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'profile:update')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      const result = await media.deleteItem(auth.actorId, auth.accountId, itemId,
        {requestId: request.id, correlationId: request.id})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to delete identity media')
    }
  })

  app.put('/v1/identity-media/:itemId/reaction', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      const result = await media.setReaction(auth, itemId, (request.body as {type?: unknown} | null)?.type)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Identity media reaction failed')
    }
  })

  app.delete('/v1/identity-media/:itemId/reaction', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      return reply.send(successEnvelope(await media.removeReaction(auth, itemId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Identity media reaction removal failed')
    }
  })

  app.post('/v1/identity-media/:itemId/save', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      return reply.send(successEnvelope(await media.save(auth, itemId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Identity media save failed')
    }
  })

  app.delete('/v1/identity-media/:itemId/save', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      return reply.send(successEnvelope(await media.unsave(auth, itemId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Identity media unsave failed')
    }
  })

  app.get('/v1/identity-media/:itemId/comments', feedConfig, async (request, reply) => {
    try {
      const {itemId} = request.params as {itemId: string}
      const query = request.query as Record<string, unknown>
      const page = await media.listComments(itemId, viewer(request), {
        limit: parseLimit(query.limit),
        cursor: decodeCursor(query.cursor),
      })
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load identity media comments')
    }
  })

  app.post('/v1/identity-media/:itemId/comments', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {itemId} = request.params as {itemId: string}
      const created = await media.createComment(auth, itemId, (request.body as {text?: unknown} | null)?.text)
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to create identity media comment')
    }
  })

  app.delete('/v1/identity-media/comments/:commentId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      return reply.send(successEnvelope(await media.deleteComment(auth.actorId, commentId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to delete identity media comment')
    }
  })
}
