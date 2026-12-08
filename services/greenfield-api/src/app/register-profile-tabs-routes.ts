import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {ProfileTabsService} from '../domains/profile-tabs/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

const tabParams = {type: 'object', additionalProperties: false, required: ['tabId'],
  properties: {tabId: {type: 'string', format: 'uuid'}}}

const targetSchema = {type: 'object', additionalProperties: true, properties: {
  collectionId: {type: 'string', minLength: 1, maxLength: 200},
  collectionName: {type: 'string', minLength: 1, maxLength: 120},
  feedId: {type: 'string', minLength: 1, maxLength: 200},
  feedTitle: {type: 'string', minLength: 1, maxLength: 120},
  moduleId: {type: 'string', minLength: 1, maxLength: 200},
  url: {type: 'string', minLength: 1, maxLength: 2048},
}}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    return sendError(reply, code, (error as Error).message || fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function rejectUnknownBody(allowed: readonly string[]) {
  const permitted = new Set(allowed)
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return
    const unknown = Object.keys(request.body as Record<string, unknown>).filter(key => !permitted.has(key))
    if (unknown.length > 0) return sendError(reply, 'VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id)
  }
}

export async function registerProfileTabsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  _config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const tabs = new ProfileTabsService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }

  app.get('/v1/me/profile-tabs', {...profileConfig}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope({tabs: await tabs.listForOwner(auth.actorId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list profile tabs') }
  })

  app.post('/v1/me/profile-tabs', {
    ...writeConfig, preValidation: rejectUnknownBody(['kind', 'title', 'icon', 'target']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['kind', 'title'],
      properties: {
        kind: {type: 'string', enum: ['collection', 'module', 'feed', 'link']},
        title: {type: 'string', minLength: 1, maxLength: 80},
        icon: {type: ['string', 'null'], maxLength: 64},
        target: targetSchema,
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const body = request.body as {kind: string; title: string; icon?: string | null; target?: unknown}
      const tab = await tabs.create(auth.actorId, auth.accountId, body)
      return reply.code(201).send(successEnvelope({tab}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create profile tab') }
  })

  app.patch('/v1/me/profile-tabs/:tabId', {
    ...writeConfig, preValidation: rejectUnknownBody(['title', 'icon', 'target', 'hidden', 'expectedVersion']),
    schema: {params: tabParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], minProperties: 2, properties: {
        title: {type: 'string', minLength: 1, maxLength: 80},
        icon: {type: ['string', 'null'], maxLength: 64},
        target: targetSchema,
        hidden: {type: 'boolean'},
        expectedVersion: {type: 'integer', minimum: 1},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {tabId} = request.params as {tabId: string}
      const tab = await tabs.patch(auth.actorId, auth.accountId, tabId,
        request.body as {title?: string; icon?: string | null; target?: unknown; hidden?: boolean; expectedVersion: number})
      return reply.send(successEnvelope({tab}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update profile tab') }
  })

  app.post('/v1/me/profile-tabs/order', {
    ...writeConfig, preValidation: rejectUnknownBody(['tabIds']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['tabIds'],
      properties: {tabIds: {type: 'array', minItems: 1, maxItems: 25, items: {type: 'string', format: 'uuid'}}}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const ordered = await tabs.reorder(auth.actorId, (request.body as {tabIds: string[]}).tabIds)
      return reply.send(successEnvelope({tabs: ordered}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to reorder profile tabs') }
  })

  app.delete('/v1/me/profile-tabs/:tabId', {
    ...writeConfig, schema: {params: tabParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {tabId} = request.params as {tabId: string}
      await tabs.remove(auth.actorId, tabId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete profile tab') }
  })
}
