import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {PinRegistryService, validatePinKind} from '../domains/feeds/pin-registry.js'
import {QuietRulesService} from '../domains/quiet/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * X audit finds 401, 404 and 407. One Quiet list (topic rests plus
 * reposts-only rules, each with its reason and real effect) and one
 * registry for everything pinnable. Auth is called inline per handler so
 * the Atlas analyser records these as authenticated, as saved-items does.
 */
export async function registerQuietRegistryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean; publicApiUrl: string},
): Promise<void> {
  const quiet = new QuietRulesService(db)
  const registry = new PinRegistryService(db, options.publicApiUrl)
  const disabled = (reply: any, request: any) =>
    reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))

  app.get('/v1/me/quiet', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const [topicRests, authorRules] = await Promise.all([
        quiet.listRests(auth.accountId), quiet.listAuthorQuiet(auth.actorId),
      ])
      return reply.send(successEnvelope({topicRests, authorRules}, request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to load your quiet list') }
  })

  app.post('/v1/me/quiet/topics/:tag/rest', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await quiet.restTopic(auth.accountId, request.params.tag), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to rest that topic') }
  })

  app.post('/v1/me/quiet/topics/rest-all', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      const items = await quiet.restTopics(auth.accountId, (request.body as any)?.tags)
      return reply.send(successEnvelope({items}, request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to rest those topics') }
  })

  app.delete('/v1/me/quiet/topics/:tag/rest', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await quiet.wakeTopic(auth.accountId, request.params.tag), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to wake that topic') }
  })

  app.post('/v1/me/quiet/identities/:identityId/reposts', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await quiet.quietReposts(auth.actorId, request.params.identityId), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to quiet those reposts') }
  })

  app.delete('/v1/me/quiet/identities/:identityId/reposts', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await quiet.unquietReposts(auth.actorId, request.params.identityId), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to remove that quiet rule') }
  })

  app.get('/v1/me/pin-registry', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await registry.registry(auth.accountId, auth.actorId), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to load your pins') }
  })

  app.post('/v1/me/pin-registry/:kind/:targetId', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const kind = validatePinKind(request.params.kind)
      return reply.send(successEnvelope(await registry.pin(auth.accountId, auth.actorId, kind, request.params.targetId), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to pin that') }
  })

  app.delete('/v1/me/pin-registry/:kind/:targetId', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const kind = validatePinKind(request.params.kind)
      return reply.send(successEnvelope(await registry.unpin(auth.accountId, kind, request.params.targetId), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to unpin that') }
  })

  app.put('/v1/me/pin-registry/order', options.writeConfig, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return disabled(reply, request)
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await registry.reorder(auth.accountId, auth.actorId, (request.body as any)?.keys), request.id))
    } catch (error: any) { return mapError(reply, error, request.id, 'Failed to reorder your pins') }
  })
}
