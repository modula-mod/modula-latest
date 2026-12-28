import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AdminCoreService} from '../domains/admin/core-service.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const pagingQuery = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {type: 'integer', minimum: 1, maximum: 100},
    offset: {type: 'integer', minimum: 0, maximum: 100000},
  },
} as const

const usersQuery = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {type: 'integer', minimum: 1, maximum: 100},
    offset: {type: 'integer', minimum: 0, maximum: 100000},
    search: {type: 'string', minLength: 1, maxLength: 200},
    status: {type: 'string', minLength: 1, maxLength: 50},
  },
} as const

const accountParams = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId'],
  properties: {accountId: {type: 'string', minLength: 1, maxLength: 200}},
} as const

/**
 * Admin core: overview, audit trail and user controls.
 * Admin-only via the allowlisted-handle pattern (config.adminHandles):
 * 401 unauthenticated, 403 non-admin.
 */
export async function registerAdminCoreRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; adminWriteConfig: Record<string, unknown>},
): Promise<void> {
  const service = new AdminCoreService(db)

  const requireAdmin = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) {
      reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
      return null
    }
    const account = await db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', auth.accountId)
      .executeTakeFirst()
    if (!account || !config.adminHandles.includes(account.primary_handle.toLowerCase())) {
      reply.code(403).send(failureEnvelope('FORBIDDEN', 'Admin access required', request.id))
      return null
    }
    const actor = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actorId'])
      .where('actors.account_id', '=', auth.accountId)
      .where('actors.deleted_at', 'is', null)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('actors.created_at', 'asc')
      .executeTakeFirst()
    if (!actor) {
      reply.code(403).send(failureEnvelope('FORBIDDEN', 'Admin account has no actor profile', request.id))
      return null
    }
    return {accountId: auth.accountId, actorId: actor.actorId, handle: account.primary_handle}
  }

  app.get('/v1/admin/overview', {...routeConfig.profileConfig}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      return reply.send(successEnvelope(await service.overview(viewer), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load admin overview')
    }
  })

  app.get('/v1/admin/audit', {...routeConfig.profileConfig, schema: {querystring: pagingQuery}}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      const query = (request.query ?? {}) as {limit?: number; offset?: number}
      return reply.send(successEnvelope(await service.listAudit(query), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list admin audit events')
    }
  })

  app.get('/v1/admin/users', {...routeConfig.profileConfig, schema: {querystring: usersQuery}}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      const query = (request.query ?? {}) as {search?: string; status?: string; limit?: number; offset?: number}
      return reply.send(successEnvelope(await service.listUsers(query), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list users')
    }
  })

  app.get('/v1/admin/users/:accountId', {...routeConfig.profileConfig, schema: {params: accountParams}}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      const {accountId} = request.params as {accountId: string}
      return reply.send(successEnvelope(await service.getUser(accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load user')
    }
  })

  app.post('/v1/admin/users/:accountId/suspend', {...routeConfig.adminWriteConfig, schema: {params: accountParams}}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      const {accountId} = request.params as {accountId: string}
      return reply.send(successEnvelope(await service.suspend(viewer, accountId, config.adminHandles, request.id), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to suspend user')
    }
  })

  app.post('/v1/admin/users/:accountId/unsuspend', {...routeConfig.adminWriteConfig, schema: {params: accountParams}}, async (request, reply) => {
    const viewer = await requireAdmin(request, reply)
    if (!viewer) return
    try {
      const {accountId} = request.params as {accountId: string}
      return reply.send(successEnvelope(await service.unsuspend(viewer, accountId, config.adminHandles, request.id), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to unsuspend user')
    }
  })
}
