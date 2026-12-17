import type {FastifyInstance} from 'fastify'
import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'

import type {ModulaDb} from '../database/client.js'
import {ReleaseTruthService} from '../domains/release-truth/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'RATE_LIMITED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(
    publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback,
    requestId,
  ))
}

const uuid = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const id = {type: 'string', minLength: 1, maxLength: 160}
const params = (properties: Record<string, unknown>) => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
})

/**
 * Finds 473 / 474 / 480. Diagnostic results are owner-private and are not
 * approval; compatibility writes are admin test records; game length uses
 * only explicit opt-in Modula submissions. No signing or publishing code is
 * called from this file.
 */
export async function registerReleaseTruthRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const service = new ReleaseTruthService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const gameId = (request: any) => resolveCanonicalModuleId(String(request.params.gameId ?? ''))

  app.post('/v1/forge/drafts/:id/diagnostics', write({
    schema: {params: params({id: uuid}), body: {type: 'object', additionalProperties: false}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.code(201).send(successEnvelope(await service.runDiagnostic(auth.accountId, String(request.params.id)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to run this diagnostic') }
  })

  app.get('/v1/forge/drafts/:id/diagnostics', read({
    schema: {params: params({id: uuid})},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.listDiagnostics(auth.accountId, String(request.params.id)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load diagnostics') }
  })

  app.get('/v1/registry/device-compatibility', read({
    schema: {querystring: {type: 'object', additionalProperties: false, required: ['deviceProfile'], properties: {
      deviceProfile: {type: 'string', maxLength: 40}, outcome: {type: 'string', maxLength: 40}, limit: {type: 'string', maxLength: 4}, offset: {type: 'string', maxLength: 7},
    }}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.compatibilityList(request.query ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load device compatibility') }
  })

  app.get('/v1/registry/products/:productId/device-compatibility', read({
    schema: {
      params: params({productId: id}),
      querystring: {type: 'object', additionalProperties: false, required: ['version', 'deviceProfile'], properties: {
        version: {type: 'string', maxLength: 80}, deviceProfile: {type: 'string', maxLength: 40},
      }},
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.compatibility(String(request.params.productId), request.query ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load device compatibility') }
  })

  app.post('/v1/admin/registry/products/:productId/device-compatibility/tests', write({
    schema: {params: params({productId: id}), body: {type: 'object', additionalProperties: true}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try { return reply.code(201).send(successEnvelope(await service.recordCompatibilityTest(auth.accountId, String(request.params.productId), request.body ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to record this compatibility test') }
  })

  app.post('/v1/admin/registry/device-compatibility/tests/:testId/invalidate', write({
    schema: {params: params({testId: uuid}), body: {type: 'object', additionalProperties: false, required: ['reason'], properties: {reason: {type: 'string', maxLength: 500}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:ops')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.invalidateCompatibilityTest(auth.accountId, String(request.params.testId), request.body ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to invalidate this compatibility test') }
  })

  app.get('/v1/gubic/games/:gameId/length', read({
    schema: {params: params({gameId: id}), querystring: {type: 'object', additionalProperties: false, properties: {weeklyMinutes: {type: 'string', maxLength: 12}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.gameLength(gameId(request), request.query ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load game length') }
  })

  app.get('/v1/gubic/games/:gameId/length/me', read({
    schema: {params: params({gameId: id})},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.myPlayTimes(auth.accountId, gameId(request)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load your game times') }
  })

  app.put('/v1/gubic/games/:gameId/length/me', write({
    schema: {params: params({gameId: id}), body: {type: 'object', additionalProperties: true}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.putPlayTime(auth.accountId, gameId(request), request.body ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to save your game time') }
  })

  app.delete('/v1/gubic/games/:gameId/length/me/:playstyle', write({
    schema: {params: params({gameId: id, playstyle: {type: 'string', maxLength: 40}})},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.deletePlayTime(auth.accountId, gameId(request), String(request.params.playstyle)), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to delete your game time') }
  })

  app.get('/v1/gubic/me/backlog-by-time', read({
    schema: {querystring: {type: 'object', additionalProperties: false, required: ['availableMinutes'], properties: {availableMinutes: {type: 'string', maxLength: 12}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try { return reply.send(successEnvelope(await service.backlogByTime(auth.accountId, request.query ?? {}), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to load your backlog by time') }
  })
}
