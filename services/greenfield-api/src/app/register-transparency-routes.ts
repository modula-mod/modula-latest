import type {FastifyInstance, FastifyReply} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {TransparencyService} from '../domains/transparency/service.js'
import {resolveManageActingActor} from '../domains/company-pages/service.js'
import {requireAuth} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

const communityParams = {
  type: 'object', additionalProperties: false, required: ['communityId'],
  properties: {communityId: {type: 'string', format: 'uuid'}},
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    return reply.code(statusForError(code as any)).send(failureEnvelope(code as any, (error as Error).message || fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR' as any)).send(failureEnvelope('SERVER_ERROR' as any, fallback, requestId))
}

/** Finds 419/422/423. See domains/transparency/service.ts. */
export async function registerTransparencyRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const service = new TransparencyService(db, config)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', requestId))
    return false
  }

  app.get('/v1/communities/:communityId/about', {...profileConfig, schema: {params: communityParams}}, async (request, reply) => {
    try {
      const {communityId} = request.params as {communityId: string}
      return reply.send(successEnvelope({about: await service.communityAbout(communityId, request.auth?.actorId ?? null)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load community About') }
  })

  app.put('/v1/communities/:communityId/rules', {
    ...writeConfig,
    schema: {params: communityParams, body: {
      type: 'object', additionalProperties: false, required: ['rules'],
      properties: {rules: {type: 'array', minItems: 1, maxItems: 20, items: {
        type: 'object', additionalProperties: false, required: ['title'],
        properties: {title: {type: 'string', minLength: 1, maxLength: 120}, body: {type: 'string', maxLength: 1000}},
      }}},
    }},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const {communityId} = request.params as {communityId: string}
      const body = request.body as {rules: unknown}
      return reply.send(successEnvelope({ruleVersion: await service.publishCommunityRules(communityId, auth.actorId, body.rules)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to publish community rules') }
  })

  // Search feedback is primary-identity only by design (search runs as the
  // primary identity; a per-primary cap cannot be multiplied by switching
  // identities), so X-Acting-Actor is deliberately not read here.
  app.post('/v1/search/relevance-feedback', {
    ...writeConfig,
    schema: {body: {
      type: 'object', additionalProperties: false, required: ['query', 'entityType', 'entityId', 'relevant'],
      properties: {
        query: {type: 'string', minLength: 1, maxLength: 500},
        entityType: {type: 'string', enum: ['post', 'profile', 'module', 'module-release']},
        entityId: {type: 'string', minLength: 1, maxLength: 200},
        relevant: {type: 'boolean'},
      },
    }},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.recordSearchFeedback(auth.actorId, request.body as Record<string, unknown>), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to store search feedback') }
  })

  app.delete('/v1/search/relevance-feedback', {...writeConfig}, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.clearSearchFeedback(auth.actorId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to clear search feedback') }
  })

  app.put('/v1/identities/me/declared-label', {
    ...writeConfig,
    schema: {body: {
      type: 'object', additionalProperties: false, required: ['label'],
      properties: {
        label: {type: 'string', enum: ['fan', 'parody']},
        subject: {type: ['string', 'null'], maxLength: 80},
      },
    }},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const body = request.body as {label: unknown; subject?: unknown}
      // Acting identity at the MANAGE line, fail closed: a fan/parody
      // declaration is identity management, not content, so the owner
      // or a Page Admin may declare it and an Editor may not (the
      // requireManager line updatePage and channel manage use).
      // Acting as a Page/Company labels that identity, never silently
      // the person behind it.
      const actingActorId = await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      return reply.send(successEnvelope({declaredLabel: await service.setDeclaredLabel(actingActorId, body.label, body.subject)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to set declared label') }
  })

  app.delete('/v1/identities/me/declared-label', {...writeConfig}, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      // Same manage line as PUT: clearing is the sensitive direction
      // (an Editor must not silently remove a label the owner declared).
      const actingActorId = await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      return reply.send(successEnvelope(await service.clearDeclaredLabel(actingActorId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to clear declared label') }
  })
}
