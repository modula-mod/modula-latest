import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import type {SearchActorContext} from '../domains/search/contracts.js'
import {HydratedSearchService} from '../domains/search/hydrated.js'
import {successEnvelope} from '../transport/envelope.js'

/**
 * GET /v1/search/hydrated - the index search with the page's posts and
 * identities hydrated server-side (see domains/search/hydrated.ts).
 * Same query contract, same actor resolution and same feed rate limit
 * as GET /v1/search; the resolver and error mapper are passed in so
 * this route can never drift from the index route's auth or errors.
 * Anonymous callers get exactly what anonymous index search authorises.
 */
export async function registerHydratedSearchRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {
    feedConfig: Record<string, any>
    resolveSearchActorContext: (request: any) => Promise<SearchActorContext>
    mapDomainError: (reply: any, error: any, requestId: string, fallback: string) => any
  },
): Promise<void> {
  const hydrated = new HydratedSearchService(db, config)

  app.get('/v1/search/hydrated', options.feedConfig, async (request: any, reply: any) => {
    try {
      const data = await hydrated.search(
        request.query as Record<string, unknown>,
        await options.resolveSearchActorContext(request),
      )
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return options.mapDomainError(reply, error, request.id, 'Hydrated search failed')
    }
  })
}
