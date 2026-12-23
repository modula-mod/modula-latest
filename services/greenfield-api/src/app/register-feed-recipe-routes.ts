import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {FeedRecipeService, parseSampleLimit} from '../domains/feeds/recipe.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * Find 298 — inspectable Feed Recipes. One read-only endpoint, with the
 * same auth-optional posture as GET /v1/feeds/:feedId and its items: a
 * signed-in viewer's blocks/mutes and following rule apply to the
 * samples exactly as they do in the feed itself.
 *
 * GET /v1/feeds/:feedId/recipe[?samples=0..10]
 */
export async function registerFeedRecipeRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const recipes = new FeedRecipeService(db, config.publicApiUrl)

  app.get('/v1/feeds/:feedId/recipe', options.feedConfig, async (request: any, reply: any) => {
    try {
      const {feedId} = request.params as {feedId: string}
      const query = (request.query ?? {}) as Record<string, unknown>
      const recipe = await recipes.getRecipe(feedId, request.auth?.actorId ?? null, parseSampleLimit(query.samples))
      return reply.send(successEnvelope(recipe, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load the feed recipe')
    }
  })
}
