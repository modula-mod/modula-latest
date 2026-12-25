import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AdminRegistryService} from '../domains/admin/registry-service.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

/**
 * Admin registry browser (Slice C) — READ-ONLY by design.
 *   GET /v1/admin/registry/modules                extensions + catalogue across ALL
 *                                                 catalogue_status values, search/filter, paged
 *   GET /v1/admin/registry/modules/:extensionId   detail + ALL releases (incl. draft,
 *                                                 quarantined, revoked — states the public
 *                                                 catalogue hides)
 *
 * Deliberately NOT here, because they already exist and must not be
 * duplicated: release quarantine/publish/revoke/verify/signature
 * (POST /v1/admin/registry/releases/*, src/modules/routes/index.ts,
 * registry authority) and the verification admin
 * (/v1/admin/qa/verification/*). This file registers GET routes only
 * and writes nothing.
 *
 * Admin-only via the allowlisted-handle pattern (config.adminHandles),
 * exactly as register-admin-push-routes.ts: 401 unauthenticated,
 * 403 non-admin.
 */
export async function registerAdminRegistryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; adminWriteConfig: Record<string, unknown>},
): Promise<void> {
  const service = new AdminRegistryService(db)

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

  app.get('/v1/admin/registry/modules', {
    ...routeConfig.profileConfig,
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: {type: 'integer', minimum: 1, maximum: 100},
          offset: {type: 'integer', minimum: 0},
          search: {type: 'string', minLength: 1, maxLength: 200},
          catalogueStatus: {type: 'string', minLength: 1, maxLength: 64},
          status: {type: 'string', minLength: 1, maxLength: 64},
        },
      },
    },
  }, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      const query = (request.query ?? {}) as {search?: string; catalogueStatus?: string; status?: string; limit?: number; offset?: number}
      return reply.send(successEnvelope({modules: await service.listModules(query)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list registry modules')
    }
  })

  app.get('/v1/admin/registry/modules/:extensionId', {
    ...routeConfig.profileConfig,
    schema: {
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['extensionId'],
        properties: {extensionId: {type: 'string', minLength: 1, maxLength: 200}},
      },
    },
  }, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(successEnvelope({module: await service.getModule(extensionId)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load registry module')
    }
  })
}
