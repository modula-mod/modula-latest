import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {SavedItemsService} from '../domains/saved-items/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit} from '../transport/pagination.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  const details =
    error && typeof error === 'object' && 'details' in error && (error as any).details
    && typeof (error as any).details === 'object'
      ? (error as any).details as Record<string, unknown>
      : undefined
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId,
    details ? {details} : undefined))
}

const itemTypeParam = {type: 'string', pattern: '^(post|module|record|profile_media)$'}
const itemIdParam = {type: 'string', minLength: 1, maxLength: 128}
const itemParams = {
  type: 'object', additionalProperties: false, required: ['itemType', 'itemId'],
  properties: {itemType: itemTypeParam, itemId: itemIdParam},
}

/**
 * SAVED-ITEMS-01. A real first-party backing store for saved items.
 *
 * Until now "saved" only existed per type (posts in post_saves, nothing
 * else). These endpoints own the generic collection: save any post,
 * module, module record or identity picture (188) by reference, list what an account saved with
 * an optional type filter, check whether a single item is saved, and
 * unsave it. A saved item is a pointer, not content — saving validates
 * the target exists and the account may see it, and unsave is a hard
 * delete. Saving is idempotent: a re-save returns the original row.
 *
 * Each handler calls requireCapability inline (rather than through a
 * shared wrapper) so the Atlas static analysis records these routes as
 * AUTHENTICATED with capability saved:manage — the wrapper form hides
 * the auth call from the analyser, which is how the Genesis routes ended
 * up misclassified as PUBLIC. Runtime behaviour is identical either way.
 */
export async function registerSavedItemsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const savedItems = new SavedItemsService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.post('/v1/me/saved-items', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['itemType', 'itemId'],
        properties: {
          itemType: itemTypeParam,
          itemId: itemIdParam,
          itemContext: {type: 'string', minLength: 1, maxLength: 128},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const result = await savedItems.save(auth.accountId, auth.actorId, {
        itemType: (request.body as any)?.itemType,
        itemId: (request.body as any)?.itemId,
        itemContext: (request.body as any)?.itemContext ?? null,
      })
      return reply.code(result.created ? 201 : 200).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to save item')
    }
  })

  app.get('/v1/me/saved-items', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          type: itemTypeParam,
          limit: {type: 'integer', minimum: 1, maximum: 50},
          cursor: {type: 'string', minLength: 1, maxLength: 512},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const page = await savedItems.list(auth.accountId, {
        type: (query.type as any) ?? null,
        limit: parseLimit(query.limit),
        cursor: decodeCursor(query.cursor),
      })
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load saved items')
    }
  })

  app.get('/v1/me/saved-items/:itemType/:itemId', read({
    schema: {params: itemParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const params = (request.params ?? {}) as Record<string, unknown>
      const saved = await savedItems.isSaved(auth.accountId, params.itemType as any, params.itemId as any)
      return reply.send(successEnvelope({saved, itemType: params.itemType, itemId: params.itemId}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to check saved item')
    }
  })

  app.delete('/v1/me/saved-items/:itemType/:itemId', write({
    schema: {params: itemParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const params = (request.params ?? {}) as Record<string, unknown>
      await savedItems.unsave(auth.accountId, params.itemType as any, params.itemId as any)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to remove saved item')
    }
  })
}
