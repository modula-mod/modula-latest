import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {IdentityStandingService} from '../domains/moderation/standing.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Find 238, read-only slice: your own identity standing.
 *
 *   GET /v1/me/standing?limit=&cursor=
 *
 * Private to the requesting identity by construction — the identity comes
 * from the session, never from a parameter, so there is no way to ask for
 * someone else's standing. See domains/moderation/standing.ts for what a
 * decision card carries, what is never disclosed, and the honest limits
 * (no expiry, no appeal route yet, named target-type coverage).
 */
export async function registerIdentityStandingRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const service = new IdentityStandingService(db)

  app.get('/v1/me/standing', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const query = (request.query ?? {}) as Record<string, unknown>
    const rawLimit = query.limit === undefined ? undefined : Number(query.limit)
    if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1)) {
      return reply.code(statusForError('VALIDATION_FAILED'))
        .send(failureEnvelope('VALIDATION_FAILED', 'limit must be a positive whole number', request.id))
    }
    try {
      const standing = await service.standing(
        {actorId: auth.actorId, accountId: auth.accountId},
        {limit: rawLimit, cursor: typeof query.cursor === 'string' ? query.cursor : null},
      )
      return reply.send(successEnvelope(standing, request.id))
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
      const publicCode = code === 'VALIDATION_FAILED' ? code : 'SERVER_ERROR'
      return reply.code(statusForError(publicCode as any)).send(failureEnvelope(
        publicCode,
        publicCode === 'SERVER_ERROR' ? 'Unable to read your standing' : (error as Error).message,
        request.id,
      ))
    }
  })
}
