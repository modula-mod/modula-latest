/** Teach Moliboo once (find 499): /v1/intelligence/taught-routines.
 * Authenticated personal account only; no run/execute route exists. */
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {requireAuth} from '../../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {realVerbVerifier, TaughtRoutineService} from './service.js'
import {TaughtError} from './validate.js'

type RouteConfig = Record<string, unknown>
function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}
function mapError(reply: any, error: unknown, requestId: string) {
  if (error instanceof TaughtError) return sendError(reply, error.code, error.message, requestId)
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'PERMISSION_REVIEW_REQUIRED', 'MODULE_PERMISSION_DENIED', 'INSTALLATION_DISABLED', 'UNTRUSTED_RELEASE', 'FUNCTION_NOT_AVAILABLE'].includes(code ?? '')) {
    return sendError(reply, code, (error as Error).message, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', 'Taught routine request failed', requestId)
}

export async function registerTaughtRoutineRoutes(
  app: FastifyInstance, db: ModulaDb, config: AppConfig,
  options: {writeConfig: RouteConfig; profileConfig: RouteConfig; mutationsAllowed: boolean},
) {
  const routines = new TaughtRoutineService(db, realVerbVerifier(db, config))
  const {writeConfig, profileConfig, mutationsAllowed} = options
  const handle = (mutating: boolean, run: (a: string, r: any) => Promise<unknown>, code = 200) =>
    async (request: any, reply: any) => {
      if (mutating && !mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireAuth(request, reply)
      if (!auth) return
      try { return reply.code(code).send(successEnvelope(await run(auth.accountId, request), request.id)) }
      catch (error) { return mapError(reply, error, request.id) }
    }
  const id = (r: any) => String(r.params.routineId)
  app.post('/v1/intelligence/taught-routines', writeConfig, handle(true, (a, r) => routines.create(a, r.body), 201))
  app.get('/v1/intelligence/taught-routines', profileConfig, handle(false, a => routines.list(a)))
  app.get('/v1/intelligence/taught-routines/:routineId', profileConfig, handle(false, (a, r) => routines.get(a, id(r))))
  app.post('/v1/intelligence/taught-routines/:routineId/revisions', writeConfig, handle(true, (a, r) => routines.addRevision(a, id(r), r.body), 201))
  app.post('/v1/intelligence/taught-routines/:routineId/trials', writeConfig, handle(true, (a, r) => routines.trial(a, id(r), r.body), 201))
  app.post('/v1/intelligence/taught-routines/:routineId/ready', writeConfig, handle(true, (a, r) => routines.markReady(a, id(r))))
  app.delete('/v1/intelligence/taught-routines/:routineId', writeConfig, handle(true, (a, r) => routines.remove(a, id(r))))
}
