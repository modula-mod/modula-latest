import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {PublicIdentityPreviewService} from '../domains/profiles/public-preview.js'
import {InteractedPostsService} from '../domains/search/interacted.js'
import {requireAuth} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit} from '../transport/pagination.js'

/**
 * Finds 1004 and 1002.
 *
 *   GET /v1/identities/me/public-preview  my identity and posts as
 *        the real signed-out reads return them, bannered, audited,
 *        with the scope it does not cover named. No target parameter
 *        exists: the session's own identity is the only one it can
 *        preview, and anonymous is the only viewer class.
 *   GET /v1/me/interacted-posts           search only posts I reacted
 *        to, commented on or saved, re-authorised per post at read
 *        time. Opened/impressions are unavailable, said plainly.
 *
 * Both are the caller's own data, so both answer no-store. Auth is
 * called inline in each handler so the Atlas analyser records these
 * as authenticated, the same reason the saved-items routes do it.
 */
export async function registerFinds1002And1004Routes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: Record<string, any>; feedConfig: Record<string, any>; publicApiUrl: string},
): Promise<void> {
  const preview = new PublicIdentityPreviewService(db, options.publicApiUrl)
  const interacted = new InteractedPostsService(db, options.publicApiUrl)

  const fail = (reply: any, error: any, requestId: string, fallback: string) => {
    const code = ['VALIDATION_FAILED', 'NOT_FOUND'].includes(error?.code) ? error.code : 'SERVER_ERROR'
    return reply.code(statusForError(code)).send(failureEnvelope(code, code === 'SERVER_ERROR' ? fallback : error.message, requestId))
  }

  app.get('/v1/identities/me/public-preview', options.profileConfig, async (request: any, reply: any) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const result = await preview.preview(auth.actorId, auth.accountId, {
        limit: parseLimit(query.limit),
        cursor: decodeCursor(query.cursor),
        requestId: request.id,
      })
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error: any) {
      if (!['VALIDATION_FAILED', 'NOT_FOUND'].includes(error?.code)) request.log?.error({err: error}, 'public preview failed')
      return fail(reply, error, request.id, 'Unable to build the public preview')
    }
  })

  app.get('/v1/me/interacted-posts', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const query = request.query as Record<string, unknown>
      const result = await interacted.search(auth.actorId, {
        q: query.q,
        kinds: query.kinds,
        authorHandle: query.authorHandle,
        createdAfter: query.createdAfter,
        createdBefore: query.createdBefore,
        limit: parseLimit(query.limit),
        cursor: decodeCursor(query.cursor),
      })
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error: any) {
      if (!['VALIDATION_FAILED', 'NOT_FOUND'].includes(error?.code)) request.log?.error({err: error}, 'interacted posts failed')
      return fail(reply, error, request.id, 'Unable to search interacted posts')
    }
  })
}
