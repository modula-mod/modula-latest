import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {ModuleReviewsService} from '../domains/module-reviews/service.js'
import {ProductTrustSummaryService} from '../domains/module-reviews/trust-summary.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'INVALID_CURSOR'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const moduleIdParam = {type: 'string', minLength: 1, maxLength: 128}
const reviewIdParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const versionParam = {type: 'string', minLength: 1, maxLength: 64}
const ratingProperty = {type: 'integer', minimum: 1, maximum: 5}
const reviewTextProperty = {type: 'string', maxLength: 2000}

/**
 * MODULE-REVIEWS-01. Ratings + text reviews for registry modules, one
 * review per account per module version.
 *
 * This sits alongside the older bare-rating endpoint
 * PUT /v1/registry/modules/:moduleId/rating (migration 038, one rating per
 * account per module, no version, no text), which is left untouched.
 * Reviews are public-readable in the sense that any authenticated account
 * can list them; the only author fact ever returned is the public handle.
 * Moderation (migration 121) lives here too: admins with admin:moderation
 * list reviews with their hide state and hide/unhide them directly, while
 * reports themselves go through the generic POST /v1/reports surface with
 * targetType 'module_review' and are triaged in the admin reports queue.
 *
 * Each handler calls requireCapability inline (rather than through a shared
 * wrapper) so the Atlas static analysis records these routes as
 * AUTHENTICATED with capability moduleReviews — the wrapper form hides the
 * auth call from the analyser, which is how the Genesis routes ended up
 * misclassified as PUBLIC. Runtime behaviour is identical either way.
 */
export async function registerModuleReviewsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const reviews = new ModuleReviewsService(db)
  const trustSummary = new ProductTrustSummaryService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.post('/v1/registry/modules/:moduleId/reviews', write({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['moduleId'], properties: {moduleId: moduleIdParam}},
      body: {
        type: 'object', additionalProperties: false, required: ['version', 'rating'],
        properties: {version: versionParam, rating: ratingProperty, reviewText: reviewTextProperty},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moduleReviews')
    if (!auth) return
    try {
      const body = (request.body as any) ?? {}
      return reply.code(201).send(successEnvelope(await reviews.createReview(
        String((request.params as any)?.moduleId ?? ''),
        auth.accountId,
        {version: body.version, rating: body.rating, reviewText: body.reviewText},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to create your module review')
    }
  })

  app.get('/v1/registry/modules/:moduleId/reviews', read({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['moduleId'], properties: {moduleId: moduleIdParam}},
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {version: versionParam, limit: {type: 'string'}, cursor: {type: 'string', maxLength: 512}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moduleReviews')
    if (!auth) return
    try {
      const query = (request.query as any) ?? {}
      return reply.send(successEnvelope(await reviews.listReviews(
        String((request.params as any)?.moduleId ?? ''),
        auth.accountId,
        {version: query.version, limit: query.limit, cursor: query.cursor},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load module reviews')
    }
  })

  app.get('/v1/registry/modules/:moduleId/trust-summary', read({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['moduleId'], properties: {moduleId: moduleIdParam}},
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {version: versionParam},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moduleReviews')
    if (!auth) return
    try {
      const query = (request.query as any) ?? {}
      return reply.send(successEnvelope(await trustSummary.summary(
        String((request.params as any)?.moduleId ?? ''),
        {version: query.version},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load the product trust summary')
    }
  })

  app.put('/v1/registry/modules/:moduleId/reviews/:reviewId', write({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['moduleId', 'reviewId'], properties: {moduleId: moduleIdParam, reviewId: reviewIdParam}},
      body: {
        type: 'object', additionalProperties: false,
        properties: {rating: ratingProperty, reviewText: {type: ['string', 'null'], maxLength: 2000}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moduleReviews')
    if (!auth) return
    try {
      const body = (request.body as any) ?? {}
      return reply.send(successEnvelope(await reviews.updateReview(
        String((request.params as any)?.reviewId ?? ''),
        auth.accountId,
        {...(body.rating !== undefined ? {rating: body.rating} : {}), ...(body.reviewText !== undefined ? {reviewText: body.reviewText} : {})},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to update your module review')
    }
  })

  app.delete('/v1/registry/modules/:moduleId/reviews/:reviewId', write({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['moduleId', 'reviewId'], properties: {moduleId: moduleIdParam, reviewId: reviewIdParam}},
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moduleReviews')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await reviews.deleteReview(
        String((request.params as any)?.reviewId ?? ''),
        auth.accountId,
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to delete your module review')
    }
  })

  app.get('/v1/admin/moderation/module-reviews', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {hidden: {type: 'string', enum: ['true', 'false']}, limit: {type: 'string'}, cursor: {type: 'string', maxLength: 512}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const query = (request.query as any) ?? {}
      return reply.send(successEnvelope(await reviews.listModeratedReviews(
        auth.accountId,
        {hidden: query.hidden, limit: query.limit, cursor: query.cursor},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load moderated module reviews')
    }
  })

  app.post('/v1/admin/moderation/module-reviews/:reviewId/hide', write({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['reviewId'], properties: {reviewId: reviewIdParam}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}},
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      const body = (request.body as any) ?? {}
      return reply.send(successEnvelope(await reviews.hideReview(
        String((request.params as any)?.reviewId ?? ''),
        {adminAccountId: auth.accountId, adminActorId: auth.actorId, reason: body.reason},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to hide this module review')
    }
  })

  app.post('/v1/admin/moderation/module-reviews/:reviewId/unhide', write({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['reviewId'], properties: {reviewId: reviewIdParam}},
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await reviews.unhideReview(
        String((request.params as any)?.reviewId ?? ''),
        {adminAccountId: auth.accountId, adminActorId: auth.actorId},
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to unhide this module review')
    }
  })
}
