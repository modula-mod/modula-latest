import type {FastifyInstance} from 'fastify'

import {requireStepUp} from '../auth/step-up/http.js'
import type {ModulaDb} from '../database/client.js'
import {LockedSpacesService} from '../domains/locked-spaces/service.js'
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
 * Find 500. Locked spaces for the signed-in identity. Unlock is the one
 * step-up action here: recent authentication from the server-side
 * session, never anything the client asserts. Locking needs no step-up.
 * Each handler calls requireCapability inline so Atlas static analysis
 * records these routes as authenticated (the saved-items lesson).
 */
export async function registerLockedSpacesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const spaceParams = {
    type: 'object', additionalProperties: false, required: ['spaceId'],
    properties: {spaceId: {type: 'string', minLength: 1, maxLength: 64}},
  }

  app.get('/v1/me/locked-spaces', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await new LockedSpacesService(db, auth.sessionId).list(auth.accountId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load locked spaces')
    }
  })

  app.post('/v1/me/locked-spaces', {...options.writeConfig, schema: {body: {
    type: 'object', additionalProperties: false, required: ['label'],
    properties: {
      label: {type: 'string', minLength: 1, maxLength: 80},
      moduleIds: {type: 'array', maxItems: 100, items: {type: 'string', minLength: 1, maxLength: 128}},
    },
  }}}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth || !requireStepUp('locked_space_unlock', auth, reply, request.id)) return
    try {
      return reply.code(201).send(successEnvelope(await new LockedSpacesService(db, auth.sessionId).create(auth.accountId, request.body ?? {}), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to create locked space')
    }
  })

  app.post('/v1/me/locked-spaces/:spaceId/unlock', {...options.writeConfig, schema: {params: spaceParams}}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    if (!requireStepUp('locked_space_unlock', auth, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await new LockedSpacesService(db, auth.sessionId).unlock(auth.accountId, String(request.params.spaceId)), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to unlock locked space')
    }
  })

  app.post('/v1/me/locked-spaces/:spaceId/lock', {...options.writeConfig, schema: {params: spaceParams}}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await new LockedSpacesService(db, auth.sessionId).lock(auth.accountId, String(request.params.spaceId)), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to lock locked space')
    }
  })

  app.post('/v1/me/locked-spaces/:spaceId/modules', {...options.writeConfig, schema: {
    params: spaceParams,
    body: {type: 'object', additionalProperties: false, required: ['moduleId'],
      properties: {moduleId: {type: 'string', minLength: 1, maxLength: 128}}},
  }}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await new LockedSpacesService(db, auth.sessionId).addModule(auth.accountId, String(request.params.spaceId), request.body?.moduleId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to change locked space')
    }
  })

  app.delete('/v1/me/locked-spaces/:spaceId/modules/:moduleId', {...options.writeConfig, schema: {params: {
    type: 'object', additionalProperties: false, required: ['spaceId', 'moduleId'],
    properties: {
      spaceId: {type: 'string', minLength: 1, maxLength: 64},
      moduleId: {type: 'string', minLength: 1, maxLength: 128},
    },
  }}}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await new LockedSpacesService(db, auth.sessionId).removeModule(auth.accountId, String(request.params.spaceId), request.params.moduleId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to change locked space')
    }
  })

  app.delete('/v1/me/locked-spaces/:spaceId', {...options.writeConfig, schema: {params: spaceParams}}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'locked-spaces:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await new LockedSpacesService(db, auth.sessionId).delete(auth.accountId, String(request.params.spaceId)), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to delete locked space')
    }
  })
}
