import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {NotificationRulesService} from '../domains/push/rules.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const ruleKeyParams = {
  type: 'object',
  additionalProperties: false,
  required: ['key'],
  properties: {key: {type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-z0-9_]+$'}},
}

const updateBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: {type: 'boolean'},
    config: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cooldownDays: {type: 'integer', minimum: 1, maximum: 365},
        maxFires: {type: 'integer', minimum: 1, maximum: 100},
        title: {type: 'string', minLength: 1, maxLength: 120},
        body: {type: 'string', minLength: 1, maxLength: 1000},
        deepLink: {type: 'string', minLength: 1, maxLength: 500, pattern: '^modula://'},
      },
    },
  },
}

const firesQuery = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {type: 'integer', minimum: 1, maximum: 100},
    offset: {type: 'integer', minimum: 0},
  },
}

/**
 * Admin notification trigger rules (automations).
 *   GET   /v1/admin/push/rules               rules + enabled + config + last fired
 *   PATCH /v1/admin/push/rules/:key          enable/disable, config
 *   GET   /v1/admin/push/rules/:key/fires    recent fires, newest first, paginated
 *
 * Admin-only via the allowlisted-handle pattern (config.adminHandles):
 * 401 unauthenticated, 403 non-admin. Reads use the profile rate limit;
 * PATCH uses the admin write limit (10/min), like the admin send endpoint.
 * These routes never fire a rule: the worker sweep owns firing, and delivery
 * still respects each recipient's push toggle and quiet hours at dispatch.
 */
export async function registerAdminPushRulesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; adminWriteConfig: Record<string, unknown>},
): Promise<void> {
  const service = new NotificationRulesService(db)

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
    return {accountId: auth.accountId, handle: account.primary_handle}
  }

  app.get('/v1/admin/push/rules', {...routeConfig.profileConfig}, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      return reply.send(successEnvelope({rules: await service.list()}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list notification rules')
    }
  })

  app.patch('/v1/admin/push/rules/:key', {...routeConfig.adminWriteConfig, schema: {params: ruleKeyParams, body: updateBody}}, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      const {key} = request.params as {key: string}
      return reply.send(successEnvelope({rule: await service.update(key, (request.body ?? {}) as any)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update notification rule')
    }
  })

  app.get('/v1/admin/push/rules/:key/fires', {...routeConfig.profileConfig, schema: {params: ruleKeyParams, querystring: firesQuery}}, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      const {key} = request.params as {key: string}
      const query = (request.query ?? {}) as {limit?: number; offset?: number}
      const {fires, total} = await service.listFires(key, {limit: query.limit ?? 20, offset: query.offset ?? 0})
      return reply.send(successEnvelope({fires, total, limit: query.limit ?? 20, offset: query.offset ?? 0}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list notification rule fires')
    }
  })
}
