import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {DimonService, type DimonFetchLike} from './service.js'

type Access = NonNullable<Awaited<ReturnType<GreenfieldSessionService['resolveAccess']>>>

/**
 * DIMON devnet developer surface (activation prep).
 *
 * One read-only route, shaped like the monetisation routes: Bearer
 * session auth, the standard envelope, the same known-error allowlist.
 * The route is registered ONLY when config.dimon.enabled is on (see
 * register-routes.ts) — with MODULA_DIMON_SURFACE_ENABLED off (the
 * default) the surface does not exist, mirroring how
 * MODULA_MONETISATION_ENABLED keeps Money dormant. The service also
 * refuses with CAPABILITY_DISABLED when disabled, and the developer
 * gate (PR #629 pattern) refuses everyone else.
 *
 * The payload describes tDIM as a valueless test asset. There are no
 * balance, transfer, issuance or purchase routes here, by design.
 */
export async function registerDimonRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>},
  options: {fetchFn?: DimonFetchLike} = {},
) {
  const service = new DimonService(db, config.dimon, config.adminHandles, options.fetchFn)
  const authenticate = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    return auth
  }
  const action = (handler: (auth: Access, request: any) => Promise<unknown>) => async (request: any, reply: any) => {
    const auth = await authenticate(request, reply)
    if (!auth) return
    try {
      return reply.code(200).header('Cache-Control', 'no-store').send(successEnvelope(await handler(auth, request), request.id))
    } catch (error: any) {
      const code = ['VALIDATION_FAILED', 'RATE_LIMITED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED', 'UNAUTHENTICATED'].includes(error?.code) ? error.code : 'SERVER_ERROR'
      if (code === 'SERVER_ERROR') request.log?.error({err: error}, 'dimon request failed')
      return reply.code(statusForError(code)).send(failureEnvelope(code, code === 'SERVER_ERROR' ? 'Request failed' : error.message, request.id))
    }
  }

  app.get('/v1/dev/dimon/status', routeConfig.profileConfig, action(auth => service.status(auth.accountId)))
}
