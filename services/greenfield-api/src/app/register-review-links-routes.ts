import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {ReviewLinkService} from '../domains/review-links/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {sendStoredMediaFile} from './media-response.js'

type RateConfig = Record<string, unknown>
const KNOWN = ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT']

/**
 * Find 555 routes. Every route needs a session (no anonymous slice) and
 * link tokens travel in POST bodies, never URLs, so they stay out of logs
 * and history. Playback authorises inside the service — link state and
 * the attachment's still-unpublished eligibility — before the stored file
 * is handed to the range sender.
 */
export async function registerReviewLinksRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const service = new ReviewLinkService(db, config)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const body = (request: FastifyRequest) =>
    (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
  const fail = (reply: FastifyReply, request: FastifyRequest, error: unknown, fallback: string) => {
    const code = (error as {code?: string})?.code
    const known = KNOWN.includes(code ?? '')
    if (!known) request.log.error({err: error}, fallback)
    return reply.code(statusForError((known ? code : 'SERVER_ERROR') as any))
      .send(failureEnvelope((known ? code : 'SERVER_ERROR') as any, known ? (error as Error).message : fallback, request.id))
  }
  const authed = (
    fallback: string,
    handler: (accountId: string, request: FastifyRequest) => Promise<unknown>,
    created = false, mutation = true,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (mutation && !mutationsAllowed) {
      return reply.code(statusForError('CAPABILITY_DISABLED' as any))
        .send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    }
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.code(created ? 201 : 200).send(successEnvelope(await handler(auth.accountId, request), request.id))
    } catch (error) { return fail(reply, request, error, fallback) }
  }
  const param = (request: FastifyRequest, key: string) => String((request.params as any)?.[key] ?? '')

  app.post('/v1/me/review-rooms', writeConfig,
    authed('Review room creation failed', (accountId, request) => service.createRoom(accountId, body(request)), true))
  app.get('/v1/me/review-rooms/:roomId', profileConfig,
    authed('Review room failed', (accountId, request) => service.getRoom(accountId, param(request, 'roomId')), false, false))
  app.post('/v1/me/review-rooms/:roomId/versions', writeConfig,
    authed('Review version failed', (accountId, request) => service.addVersion(accountId, param(request, 'roomId'), body(request)), true))
  app.post('/v1/me/review-rooms/:roomId/links', writeConfig,
    authed('Review link creation failed', (accountId, request) => service.createLink(accountId, param(request, 'roomId'), body(request)), true))
  app.delete('/v1/me/review-rooms/:roomId/links/:linkId', writeConfig,
    authed('Review link revocation failed', (accountId, request) => service.revokeLink(accountId, param(request, 'roomId'), param(request, 'linkId'))))

  app.post('/v1/review-links/access', profileConfig,
    authed('Review link failed', (_accountId, request) => service.access(body(request).token), false, false))
  app.post('/v1/review-links/notes', writeConfig,
    authed('Review note failed', (accountId, request) => service.addNote(accountId, body(request)), true))
  app.post('/v1/review-links/approve', writeConfig,
    authed('Review approval failed', (accountId, request) => service.approve(accountId, body(request))))

  app.post('/v1/review-links/playback', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {file, download, filename} = await service.playback(body(request))
      if (download) {
        const safe = filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'review-video'
        reply.header('Content-Disposition', `attachment; filename="${safe}"`)
      }
      return sendStoredMediaFile(request, reply, file)
    } catch (error) { return fail(reply, request, error, 'Review playback failed') }
  })
}
