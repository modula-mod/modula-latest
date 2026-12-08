import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {ProfilePackageService} from '../domains/profile-packages/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

/**
 * Profile Packages routes (design §5). Conventions — envelope, capability
 * gate, unknown-body rejection, rate-limit configs, error mapping — are
 * copied from register-collections-drafts-routes.ts. The export endpoint
 * returns the composed `modula.profile` document as the success envelope's
 * data (the envelope is universal in this API) with an application/json
 * content type; the client saves those exact bytes as the package file.
 */

const profileParams = {type: 'object', additionalProperties: false, required: ['profileId'],
  properties: {profileId: {type: 'string', format: 'uuid'}}}
const handleParams = {type: 'object', additionalProperties: false, required: ['handle'],
  properties: {handle: {type: 'string', minLength: 1, maxLength: 64}}}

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

export async function registerProfilePackagesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const service = new ProfilePackageService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }

  app.get('/v1/me/profiles', {...profileConfig}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profiles, activeProfileId} = await service.list(auth.accountId)
      return reply.send(successEnvelope({profiles, activeProfileId}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list profiles') }
  })

  app.post('/v1/me/profiles', {
    ...writeConfig, preValidation: rejectUnknownBody(['name', 'package', 'fromProfileId']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['name'],
      properties: {
        name: {type: 'string', minLength: 1, maxLength: 80},
        package: {type: 'object'},
        fromProfileId: {type: 'string', format: 'uuid'},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const profile = await service.create(auth.accountId, request.body as {name: string})
      return reply.code(201).send(successEnvelope({profile}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create profile') }
  })

  app.get('/v1/me/profiles/:profileId', {...profileConfig, schema: {params: profileParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      return reply.send(successEnvelope({profile: await service.get(auth.accountId, profileId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load profile') }
  })

  app.patch('/v1/me/profiles/:profileId', {
    ...writeConfig, preValidation: rejectUnknownBody(['name', 'visibility', 'identity', 'assembly', 'settings', 'expectedVersion']),
    schema: {params: profileParams, body: {type: 'object', additionalProperties: false, minProperties: 1,
      properties: {
        name: {type: 'string', minLength: 1, maxLength: 80},
        visibility: {type: 'string', enum: ['private', 'public']},
        identity: {type: 'object'},
        assembly: {type: 'object'},
        settings: {type: 'object'},
        expectedVersion: {type: 'integer', minimum: 1},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const profile = await service.patch(auth.accountId, profileId, request.body as Record<string, unknown>)
      return reply.send(successEnvelope({profile}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update profile') }
  })

  app.delete('/v1/me/profiles/:profileId', {
    ...writeConfig, schema: {params: profileParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      await service.remove(auth.accountId, profileId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete profile') }
  })

  app.post('/v1/me/profiles/:profileId/activate', {
    ...writeConfig, schema: {params: profileParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const profile = await service.activate(auth.accountId, profileId)
      return reply.send(successEnvelope({profile}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to activate profile') }
  })

  app.get('/v1/me/profiles/:profileId/export', {...profileConfig, schema: {params: profileParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {profileId} = request.params as {profileId: string}
      const document = await service.exportDocument(auth.accountId, profileId)
      return reply.header('Content-Type', 'application/json').send(successEnvelope(document, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to export profile') }
  })

  app.get('/v1/profiles/:handle/assemblies', {...profileConfig, schema: {params: handleParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {handle} = request.params as {handle: string}
      const profiles = await service.listPublicByHandle(handle, auth.actorId)
      return reply.send(successEnvelope({profiles}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list public profiles') }
  })

  app.post('/v1/profiles/:handle/fork', {
    ...writeConfig, preValidation: rejectUnknownBody(['sourceProfileId', 'name']),
    schema: {params: handleParams, body: {type: 'object', additionalProperties: false, required: ['sourceProfileId'],
      properties: {
        sourceProfileId: {type: 'string', format: 'uuid'},
        name: {type: 'string', minLength: 1, maxLength: 80},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'profile:manage')
    if (!auth) return
    try {
      const {handle} = request.params as {handle: string}
      const body = request.body as {sourceProfileId: string; name?: string}
      const profile = await service.fork(handle, body.sourceProfileId, {accountId: auth.accountId, actorId: auth.actorId}, body.name)
      return reply.code(201).send(successEnvelope({profile}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to fork profile') }
  })
}
