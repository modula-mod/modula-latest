import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {ProductPageService} from '../domains/product-page/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const productIdParam = {type: 'string', minLength: 1, maxLength: 128}
const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const localeQuery = {type: 'object', additionalProperties: false, properties: {locale: {type: 'string', maxLength: 12}}}

/**
 * Find 24: reviewed, updatable Product Hub / Gubic product-page metadata
 * (migration 183). Reads are authenticated because What's New is tied to the
 * version the caller actually keeps. Each handler calls requireCapability
 * inline so Atlas static analysis records the auth correctly (see
 * register-module-reviews-routes.ts).
 */
export async function registerProductPageRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const pages = new ProductPageService(db, config.publicApiUrl)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const productParams = {type: 'object', additionalProperties: false, required: ['productId'], properties: {productId: productIdParam}}

  app.get('/v1/registry/products/:productId/product-page', read({
    schema: {params: productParams, querystring: localeQuery},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.getProductPage(
        String(request.params.productId), auth.accountId, request.query?.locale), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load this product page') }
  })

  app.get('/v1/registry/products/:productId/product-page/features/:slug', read({
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['productId', 'slug'],
        properties: {productId: productIdParam, slug: {type: 'string', maxLength: 48}}},
      querystring: localeQuery,
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.getFeature(
        String(request.params.productId), String(request.params.slug), auth.accountId, request.query?.locale), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load this feature') }
  })

  app.post('/v1/registry/products/:productId/product-page/revisions', write({
    schema: {
      params: productParams,
      body: {type: 'object', additionalProperties: false, properties: {
        locale: {type: 'string', maxLength: 12},
        subtitle: {type: ['string', 'null'], maxLength: 120},
        promoLine: {type: ['string', 'null'], maxLength: 400},
        media: {type: 'object'},
        features: {type: 'array', maxItems: 12},
      }},
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await pages.submitRevision(
        String(request.params.productId), auth.accountId, (request.body as any) ?? {}), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to submit this product page revision') }
  })

  app.get('/v1/registry/products/:productId/product-page/revisions', read({
    schema: {params: productParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.listOwnRevisions(String(request.params.productId), auth.accountId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load product page revisions') }
  })

  app.get('/v1/admin/moderation/product-page-revisions', read({
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {state: {type: 'string', maxLength: 16}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.listRevisionQueue(request.query?.state), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load the product page queue') }
  })

  app.post('/v1/admin/moderation/product-page-revisions/:revisionId/approve', write({
    schema: {params: {type: 'object', additionalProperties: false, required: ['revisionId'], properties: {revisionId: uuidParam}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try { return reply.send(successEnvelope(await pages.decideRevision(String(request.params.revisionId), auth.accountId, 'approved', (request.body as any)?.reason), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to decide this product page revision') }
  })

  app.post('/v1/admin/moderation/product-page-revisions/:revisionId/reject', write({
    schema: {params: {type: 'object', additionalProperties: false, required: ['revisionId'], properties: {revisionId: uuidParam}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try { return reply.send(successEnvelope(await pages.decideRevision(String(request.params.revisionId), auth.accountId, 'rejected', (request.body as any)?.reason), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to decide this product page revision') }
  })

  const responseParams = {type: 'object', additionalProperties: false, required: ['productId', 'reviewId'],
    properties: {productId: productIdParam, reviewId: uuidParam}}

  app.put('/v1/registry/products/:productId/reviews/:reviewId/developer-response', write({
    schema: {params: responseParams,
      body: {type: 'object', additionalProperties: false, required: ['body'], properties: {body: {type: 'string', maxLength: 1000}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.upsertDeveloperResponse(
        String(request.params.productId), String(request.params.reviewId), auth.accountId, (request.body as any)?.body), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to save this developer response') }
  })

  app.delete('/v1/registry/products/:productId/reviews/:reviewId/developer-response', write({
    schema: {params: responseParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.deleteDeveloperResponse(
        String(request.params.productId), String(request.params.reviewId), auth.accountId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete this developer response') }
  })

  app.get('/v1/registry/products/:productId/developer-responses', read({
    schema: {params: productParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'productPage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pages.listDeveloperResponses(String(request.params.productId)), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load developer responses') }
  })

  app.post('/v1/admin/moderation/developer-responses/:responseId/hide', write({
    schema: {params: {type: 'object', additionalProperties: false, required: ['responseId'], properties: {responseId: uuidParam}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try { return reply.send(successEnvelope(await pages.setResponseHidden(String(request.params.responseId), auth.accountId, true, (request.body as any)?.reason), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to moderate this developer response') }
  })

  app.post('/v1/admin/moderation/developer-responses/:responseId/unhide', write({
    schema: {params: {type: 'object', additionalProperties: false, required: ['responseId'], properties: {responseId: uuidParam}},
      body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try { return reply.send(successEnvelope(await pages.setResponseHidden(String(request.params.responseId), auth.accountId, false, (request.body as any)?.reason), request.id)) }
    catch (error) { return mapError(reply, error, request.id, 'Unable to moderate this developer response') }
  })
}
