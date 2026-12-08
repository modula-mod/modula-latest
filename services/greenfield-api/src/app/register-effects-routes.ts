/**
 * Effect browser routes (P9 Stage 1).
 *
 * Public reads (the browser itself needs no account): GET /v1/effects,
 * /v1/effects/categories, /v1/effects/featured, /v1/effects/:id. The
 * detail read personalises when a session is attached (favourited) but
 * stays public — the same shape as the stories rail.
 *
 * Authenticated writes call requireCapability inline (rather than through
 * a shared wrapper) so the Atlas static analysis records them as
 * AUTHENTICATED with the capability — the wrapper form hides the auth
 * call from the analyser (see register-module-reviews-routes.ts).
 * Favouriting / applying an effect is social engagement, so the
 * capability is post:engage; admin takedowns use admin:moderation, and
 * the service re-checks the admin handle (MODULA_ADMIN_HANDLES) itself.
 */
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {EffectsService} from '../domains/effects/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set([
    'VALIDATION_FAILED',
    'NOT_FOUND',
    'CONFLICT',
    'FORBIDDEN',
    'CAPABILITY_UNAVAILABLE',
    'CAPABILITY_DISABLED',
    'UNAUTHENTICATED',
    'RATE_LIMITED',
  ])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply
    .code(statusForError(publicCode as any))
    .send(
      failureEnvelope(
        publicCode as any,
        publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback,
        requestId,
      ),
    )
}

const effectIdParam = {type: 'string', minLength: 1, maxLength: 128}
const querySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    category: {type: 'string', minLength: 1, maxLength: 40},
    kind: {type: 'string', minLength: 1, maxLength: 40},
    capability: {type: 'string', minLength: 1, maxLength: 40},
    q: {type: 'string', minLength: 1, maxLength: 120},
    sort: {type: 'string', enum: ['featured', 'popular', 'newest']},
    limit: {type: 'string', minLength: 1, maxLength: 3},
    cursor: {type: 'string', minLength: 1, maxLength: 500},
    status: {type: 'string', minLength: 1, maxLength: 40},
  },
}

export async function registerEffectsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const effects = new EffectsService(db, config)
  const read = (extra: Record<string, any> = {}) => ({...options.profileConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const params = (request: any) => request.params as {id?: string}
  const effectId = (request: any) => String(params(request).id ?? '')

  app.get('/v1/effects', read({schema: {querystring: querySchema}}), async (request: any, reply: any) => {
    try {
      const query = (request.query ?? {}) as Record<string, string>
      return reply.send(
        successEnvelope(
          await effects.listEffects({
            category: query.category,
            kind: query.kind,
            capability: query.capability,
            q: query.q,
            sort: query.sort,
            limit: query.limit,
            cursor: query.cursor,
          }),
          request.id,
        ),
      )
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list effects')
    }
  })

  app.get('/v1/effects/categories', read(), async (request: any, reply: any) => {
    try {
      return reply.send(successEnvelope({items: await effects.listCategories()}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list effect categories')
    }
  })

  app.get('/v1/effects/featured', read({schema: {querystring: querySchema}}), async (request: any, reply: any) => {
    try {
      const query = (request.query ?? {}) as Record<string, string>
      return reply.send(successEnvelope({items: await effects.listFeatured(query.limit)}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list featured effects')
    }
  })

  app.get(
    '/v1/effects/:id',
    read({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
      },
    }),
    async (request: any, reply: any) => {
      try {
        return reply.send(
          successEnvelope(await effects.getEffect(effectId(request), request.auth?.accountId ?? null), request.id),
        )
      } catch (error) {
        return mapError(reply, error, request.id, 'Effect not found')
      }
    },
  )

  app.post(
    '/v1/effects/:id/favourite',
    write({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
        body: {type: 'object', additionalProperties: false},
      },
    }),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await effects.favourite(auth.accountId, effectId(request)), request.id))
      } catch (error) {
        return mapError(reply, error, request.id, 'Unable to favourite the effect')
      }
    },
  )

  app.delete(
    '/v1/effects/:id/favourite',
    write({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
      },
    }),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await effects.unfavourite(auth.accountId, effectId(request)), request.id))
      } catch (error) {
        return mapError(reply, error, request.id, 'Unable to remove the favourite')
      }
    },
  )

  app.get('/v1/me/effects/favourites', read({schema: {querystring: querySchema}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, string>
      return reply.send(
        successEnvelope(
          await effects.listFavourites(auth.accountId, {limit: query.limit, cursor: query.cursor}),
          request.id,
        ),
      )
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list favourite effects')
    }
  })

  app.post(
    '/v1/effects/:id/apply',
    write({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['surface'],
          properties: {
            surface: {type: 'string', enum: ['stories', 'reels', 'camera']},
            subjectType: {type: 'string', enum: ['story', 'reel']},
            subjectId: {type: 'string', minLength: 1, maxLength: 128},
          },
        },
      },
    }),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const body = (request.body ?? {}) as {surface?: string; subjectType?: 'story' | 'reel'; subjectId?: string}
        return reply.send(
          successEnvelope(
            await effects.recordUse(auth.accountId, effectId(request), body.surface as 'stories' | 'reels' | 'camera', body.subjectType ?? null, body.subjectId ?? null),
            request.id,
          ),
        )
      } catch (error) {
        return mapError(reply, error, request.id, 'Unable to apply the effect')
      }
    },
  )

  app.get('/v1/admin/effects', read({schema: {querystring: querySchema}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, string>
      return reply.send(
        successEnvelope(
          await effects.listAdminEffects({status: query.status, limit: query.limit, cursor: query.cursor}),
          request.id,
        ),
      )
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list effects for review')
    }
  })

  app.post(
    '/v1/admin/effects/:id/remove',
    write({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: {reason: {type: 'string', minLength: 1, maxLength: 500}},
        },
      },
    }),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'admin:moderation')
      if (!auth) return
      try {
        const body = (request.body ?? {}) as {reason?: unknown}
        return reply.send(
          successEnvelope(await effects.removeEffect(auth.accountId, effectId(request), body.reason), request.id),
        )
      } catch (error) {
        return mapError(reply, error, request.id, 'Unable to remove the effect')
      }
    },
  )

  app.post(
    '/v1/admin/effects/:id/feature',
    write({
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: effectIdParam}},
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['featured'],
          properties: {featured: {type: 'boolean'}},
        },
      },
    }),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'admin:moderation')
      if (!auth) return
      try {
        const body = (request.body ?? {}) as {featured?: unknown}
        return reply.send(
          successEnvelope(await effects.setFeatured(auth.accountId, effectId(request), body.featured), request.id),
        )
      } catch (error) {
        return mapError(reply, error, request.id, 'Unable to feature the effect')
      }
    },
  )
}
