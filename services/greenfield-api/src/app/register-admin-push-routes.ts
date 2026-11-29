import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AdminPushSendService, type AdminSendInput} from '../domains/push/admin-sends.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const sendBody = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'body', 'audience'],
  properties: {
    title: {type: 'string', minLength: 1, maxLength: 120},
    body: {type: 'string', minLength: 1, maxLength: 1000},
    deepLink: {type: 'string', minLength: 1, maxLength: 500, pattern: '^modula://'},
    audience: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: {type: 'string', enum: ['all', 'accounts']},
        accounts: {type: 'array', maxItems: 100, items: {type: 'string', minLength: 1}},
      },
    },
  },
}

/**
 * Admin push sends for the native iOS app (APNs).
 *   POST /v1/admin/push/sends        compose + enqueue a notification
 *   GET  /v1/admin/push/sends        recent sends, newest first
 *   GET  /v1/admin/push/sends/:id    one send + delivery summary counts
 *
 * Admin-only via the allowlisted-handle pattern (config.adminHandles):
 * 401 unauthenticated, 403 non-admin. POST is rate-limited to 10/min so
 * the endpoint can never become a spam vector; delivery still respects
 * each recipient's push toggle and quiet hours at dispatch time.
 */
export async function registerAdminPushRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; adminWriteConfig: Record<string, unknown>},
): Promise<void> {
  const service = new AdminPushSendService(db)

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

  app.post('/v1/admin/push/sends', {...routeConfig.adminWriteConfig, schema: {body: sendBody}}, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      const created = await service.create(sender, (request.body ?? {}) as AdminSendInput, request.id)
      return reply.code(201).send(successEnvelope({
        sendId: created.id,
        audienceCount: created.audienceCount,
        enqueuedCount: created.enqueuedCount,
        skippedCount: created.skippedCount,
        unresolved: created.unresolved,
      }, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send notification')
    }
  })

  app.get('/v1/admin/push/sends', {
    ...routeConfig.profileConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {limit: {type: 'integer', minimum: 1, maximum: 100}}}},
  }, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      const query = (request.query ?? {}) as {limit?: number}
      return reply.send(successEnvelope({sends: await service.list(query.limit ?? 20)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list sends')
    }
  })

  app.get('/v1/admin/push/sends/:id', {
    ...routeConfig.profileConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', minLength: 1, maxLength: 200}}}},
  }, async (request, reply) => {
    const sender = await requireAdmin(request, reply)
    if (!sender) return
    try {
      const {id} = request.params as {id: string}
      return reply.send(successEnvelope({send: await service.get(id)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load send')
    }
  })
}
