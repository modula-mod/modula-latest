import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {parseRelatedLimit, RelatedPostsService} from '../domains/discovery/related-posts.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * Find 415: related posts for the rail after a thread truly ends.
 * Read-only, public like the single-post read it authorises through;
 * a signed-in viewer's blocks and mutes are honoured. Clients decide
 * placement (separated, off in Focus); the server only states the posts,
 * the shared hashtags that put each one there, and the bounded basis.
 *
 * GET /v1/posts/:postId/related[?limit=1..10]
 */
export async function registerRelatedPostsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const related = new RelatedPostsService(db, config.publicApiUrl)

  app.get('/v1/posts/:postId/related', {...options.feedConfig, schema: {
    params: {type: 'object', additionalProperties: false, required: ['postId'], properties: {postId: {type: 'string', minLength: 1, maxLength: 200}}},
    querystring: {type: 'object', additionalProperties: false, properties: {limit: {type: 'string'}}},
  }}, async (request: any, reply: any) => {
    try {
      const {postId} = request.params as {postId: string}
      const limit = parseRelatedLimit((request.query ?? {}).limit)
      return reply.send(successEnvelope(
        await related.listRelated(postId, request.auth?.actorId ?? null, limit), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load related posts')
    }
  })
}
