import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {CallLinksService} from '../domains/calls/call-links.js'
import {ChecklistsService} from '../domains/messaging/checklists.js'
import type {MessagingRealtimeHub} from '../domains/messaging/realtime-hub.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Finds 476/477. Call links exist only when group calls really do (calls
 * enabled and a group cap above two); otherwise every link route is an
 * honest 503, never a lobby leading nowhere. Checklists refuse encrypted
 * conversations in the service. Tokens travel in POST bodies, never URLs,
 * so they stay out of access logs.
 */
export function registerCallLinksChecklistsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {
    feedConfig: Record<string, any>; writeConfig: Record<string, any>
    callsEnabled: boolean; groupMaxParticipants: number; hub: MessagingRealtimeHub
  },
) {
  const links = new CallLinksService(db, options.groupMaxParticipants)
  const checklists = new ChecklistsService(db)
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
  const linksOn = options.callsEnabled && options.groupMaxParticipants > 2
  const gate = (reply: any, request: any) => {
    if (linksOn) return false
    reply.code(statusForError('CAPABILITY_UNAVAILABLE'))
      .send(failureEnvelope('CAPABILITY_UNAVAILABLE', 'Call links are not available', request.id))
    return true
  }
  const announce = (actorId: string, conversationId: string, messageId: string, revision: number) => {
    void checklists.realtimeRecipients(conversationId, actorId, messageId)
      .then(ids => options.hub.publish(ids, {type: 'checklist.updated', conversationId, messageId, revision}))
      .catch(() => {})
  }

  // ---- 476: reusable call links -------------------------------------------
  app.post('/v1/calls/links', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    try { return reply.code(201).send(successEnvelope(await links.create(auth.actorId, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to create call link') }
  })
  app.get('/v1/calls/links', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.list(auth.actorId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load call links') }
  })
  app.post('/v1/calls/links/resolve', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.resolve(auth.actorId, body(request).token), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to open call link') }
  })
  app.post('/v1/calls/links/join', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.join(auth.actorId, body(request).token), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to join call link') }
  })
  app.patch('/v1/calls/links/:linkId', write(params('linkId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.update(auth.actorId, (request.params as any).linkId, body(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to update call link') }
  })
  app.post('/v1/calls/links/:linkId/rotate', write(params('linkId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.rotate(auth.actorId, (request.params as any).linkId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to rotate call link') }
  })
  app.delete('/v1/calls/links/:linkId', write(params('linkId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.revoke(auth.actorId, (request.params as any).linkId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to revoke call link') }
  })
  app.get('/v1/calls/links/:linkId/lobby', read(params('linkId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || gate(reply, request)) return
    try { return reply.send(successEnvelope(await links.lobby(auth.actorId, (request.params as any).linkId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load lobby') }
  })
  app.post('/v1/calls/links/:linkId/access/:actorId', write(params('linkId', 'actorId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth || gate(reply, request)) return
    const {linkId, actorId} = request.params as any
    try { return reply.send(successEnvelope(await links.decide(auth.actorId, linkId, actorId, body(request).action), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to update lobby access') }
  })

  // ---- 477: checklist chat messages ----------------------------------------
  app.post('/v1/conversations/:id/checklists', write(params('id')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as any
    try {
      const result = await checklists.create(auth.actorId, id, body(request))
      announce(auth.actorId, id, result.messageId, result.revision)
      return reply.code(201).send(successEnvelope(result, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create checklist') }
  })
  app.get('/v1/conversations/:id/messages/:messageId/checklist', read(params('id', 'messageId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id, messageId} = request.params as any
    try { return reply.send(successEnvelope(await checklists.get(auth.actorId, id, messageId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load checklist') }
  })
  app.get('/v1/conversations/:id/messages/:messageId/checklist/history', read(params('id', 'messageId')), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id, messageId} = request.params as any
    try { return reply.send(successEnvelope(await checklists.history(auth.actorId, id, messageId), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load checklist history') }
  })
  const mutate = (fallback: string, run: (actorId: string, p: any, b: Record<string, unknown>) => Promise<any>) =>
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const result = await run(auth.actorId, request.params, body(request))
        const list = result.checklist ?? result
        announce(auth.actorId, request.params.id, list.messageId, list.revision)
        return reply.send(successEnvelope(result, request.id))
      } catch (error) { return mapError(reply, error, request.id, fallback) }
    }
  app.patch('/v1/conversations/:id/messages/:messageId/checklist', write(params('id', 'messageId')),
    mutate('Unable to update checklist', (a, p, b) => checklists.update(a, p.id, p.messageId, b)))
  app.post('/v1/conversations/:id/messages/:messageId/checklist/items', write(params('id', 'messageId')),
    mutate('Unable to add checklist item', (a, p, b) => checklists.addItem(a, p.id, p.messageId, b)))
  app.post('/v1/conversations/:id/messages/:messageId/checklist/items/:itemId/tick', write(params('id', 'messageId', 'itemId')),
    mutate('Unable to tick checklist item', (a, p, b) => checklists.tick(a, p.id, p.messageId, p.itemId, b)))
  app.patch('/v1/conversations/:id/messages/:messageId/checklist/items/:itemId', write(params('id', 'messageId', 'itemId')),
    mutate('Unable to edit checklist item', (a, p, b) => checklists.editItem(a, p.id, p.messageId, p.itemId, b)))
  app.delete('/v1/conversations/:id/messages/:messageId/checklist/items/:itemId', write(params('id', 'messageId', 'itemId')),
    mutate('Unable to delete checklist item', (a, p) => checklists.deleteItem(a, p.id, p.messageId, p.itemId)))
  app.post('/v1/conversations/:id/messages/:messageId/checklist/items/:itemId/replies', write(params('id', 'messageId', 'itemId')),
    mutate('Unable to reply to checklist item', (a, p, b) => checklists.replyToItem(a, p.id, p.messageId, p.itemId, b)))
}
