import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../../config/env.js'
import type {ModulaDb} from '../../database/client.js'
import {requireCapability} from '../../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {AdsService} from './service.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'RATE_LIMITED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED', 'UNAUTHENTICATED'])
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

const moduleIdParam = {type: 'string', minLength: 1, maxLength: 200}
const slotIdParam = {type: 'string', minLength: 1, maxLength: 80}

/**
 * ADS-01. The platform ad bridge (Monetisation Programme §2.3, Phase M3).
 *
 * The runtime calls POST /v1/ads/fill to fill a declared slot and
 * POST /v1/ads/report to report the impression/click. The bridge
 * serves declared slots only: the slot id is checked against the
 * product's stored monetisation declaration, and an undeclared slot
 * never fills. A contribution can never load its own ad SDK or
 * arbitrary network — the only ad source is the AdProvider.
 *
 * Each handler calls requireCapability inline (rather than through a
 * shared wrapper) so the Atlas static analysis records these routes
 * as AUTHENTICATED with the ads capabilities — the wrapper form hides
 * the auth call from the analyser.
 */
export async function registerAdsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const service = new AdsService(db, config.ads)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.get('/v1/ads/status', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'ads:fill')
    if (!auth) return
    try {
      return reply.send(successEnvelope(service.status(), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Ads status failed')
    }
  })

  app.post('/v1/ads/fill', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['moduleId', 'slotId'],
        properties: {
          moduleId: moduleIdParam,
          slotId: slotIdParam,
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'ads:fill')
    if (!auth) return
    try {
      const result = await service.fillSlot(auth.accountId, request.body ?? {}, {requestId: request.id, correlationId: request.id})
      return reply.code(201).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Ad fill failed')
    }
  })

  app.post('/v1/ads/report', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['fillId', 'event'],
        properties: {
          fillId: {type: 'string', minLength: 1, maxLength: 128},
          event: {type: 'string', enum: ['impression', 'click']},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'ads:report')
    if (!auth) return
    try {
      const result = await service.reportEvent(auth.accountId, request.body ?? {}, {requestId: request.id, correlationId: request.id})
      return reply.code(201).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Ad report failed')
    }
  })
}
