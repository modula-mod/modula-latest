import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {GroupTopicsService} from '../domains/messaging/topics.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Find 503: group topics. Sending and reading messages stay on the existing
 * conversation routes (topicId in the send body, ?topicId= on the list, with
 * ?topicId=general for the un-topiced stream), so membership, blocks,
 * mentions, attachments, the disappearing timer and the encrypted-
 * conversation guard are the proven ones, not a second copy.
 */
export function registerGroupTopicsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
) {
  const topics = new GroupTopicsService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const body = (request: any) => (request.body ?? {}) as Record<string, unknown>
  const idSchema = {type: 'string', minLength: 1, maxLength: 64}
  const params = (...names: string[]) => ({
    schema: {params: {type: 'object', additionalProperties: false, required: names,
      properties: Object.fromEntries(names.map(n => [n, idSchema]))}},
  })
  const mapError = (reply: any, error: any, requestId: string, fallback: string) => {
    const code = error?.code
    if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'CONVERSATION_ENCRYPTED'].includes(code)) {
      return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
    }
    return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
  }

  app.get('/v1/conversations/:id/topics', read(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try { return reply.send(successEnvelope(await topics.list(auth.actorId, (request.params as any).id), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load topics') }
  })
  app.put('/v1/conversations/:id/topics', write(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try { return reply.send(successEnvelope(await topics.setEnabled(auth.actorId, (request.params as any).id, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to change topics') }
  })
  app.post('/v1/conversations/:id/topics', write(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try { return reply.code(201).send(successEnvelope(await topics.create(auth.actorId, (request.params as any).id, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to create topic') }
  })
  app.patch('/v1/conversations/:id/topics/:topicId', write(params('id', 'topicId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, topicId} = request.params as any
    try { return reply.send(successEnvelope(await topics.update(auth.actorId, id, topicId, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to update topic') }
  })
  // topicId travels in the body so General (null) needs no invented id.
  app.post('/v1/conversations/:id/topics/read', write(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try { return reply.send(successEnvelope(await topics.markRead(auth.actorId, (request.params as any).id, body(request).topicId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to mark topic read') }
  })
  app.put('/v1/conversations/:id/topics/notifications', write(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try { return reply.send(successEnvelope(await topics.setNotificationLevel(auth.actorId, (request.params as any).id, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to change topic notifications') }
  })
}
