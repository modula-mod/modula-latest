import {isModulaHandle} from '@modula/api-contracts'
import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {IdentityAboutService} from '../domains/profiles/about.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Find 408: About this identity.
 *
 *   GET /v1/identities/:handle/about   coarse transparency record
 *
 * Signed in or not, exactly like the identity page it hangs off, and
 * with the same answers: an identity the viewer may not see is
 * PROFILE_NOT_VISIBLE here too, so the transparency record is never a
 * way to learn about a private person. See domains/profiles/about.ts
 * for what is in it and, more importantly, what is not.
 */
export async function registerIdentityAboutRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: Record<string, any>},
): Promise<void> {
  const service = new IdentityAboutService(db)

  app.get('/v1/identities/:handle/about', options.profileConfig, async (request: any, reply: any) => {
    const {handle} = request.params as {handle: string}
    if (!isModulaHandle(handle)) {
      return reply.code(statusForError('VALIDATION_FAILED')).send(failureEnvelope('VALIDATION_FAILED', 'Invalid handle', request.id))
    }
    const resolved = await service.about(handle, request.auth?.actorId ?? null)
    if (resolved.status === 'missing') {
      return reply.code(statusForError('NOT_FOUND')).send(failureEnvelope('NOT_FOUND', 'Identity not found', request.id))
    }
    if (resolved.status === 'not-visible') {
      return reply.code(statusForError('PROFILE_NOT_VISIBLE')).send(failureEnvelope('PROFILE_NOT_VISIBLE', 'Identity not visible', request.id))
    }
    return reply.send(successEnvelope(resolved.about, request.id))
  })
}
