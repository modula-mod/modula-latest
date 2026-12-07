import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {TeenSafetyService, PARENT_CAN_SEE, PARENT_CANNOT_SEE} from '../domains/teen-safety/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const actorIdParam = {type: 'string', minLength: 1, maxLength: 200}
const linkIdParams = {
  type: 'object', additionalProperties: false, required: ['linkId'],
  properties: {linkId: {type: 'string', format: 'uuid'}},
}
const teenParams = {
  type: 'object', additionalProperties: false, required: ['teenActorId'],
  properties: {teenActorId: actorIdParam},
}

const settingsBody = {
  type: 'object', additionalProperties: false,
  properties: {
    dailyScreenTimeMinutes: {type: ['integer', 'null'], minimum: 0, maximum: 1440},
    quietHoursEnabled: {type: 'boolean'},
    quietHoursStart: {type: 'integer', minimum: 0, maximum: 23},
    quietHoursEnd: {type: 'integer', minimum: 0, maximum: 23},
    quietHoursTimeZone: {type: ['string', 'null'], minLength: 1, maxLength: 64},
    messagingMode: {type: 'string', enum: ['followed-only', 'parents-only', 'off']},
    sensitiveContentLimited: {type: 'boolean'},
    downloadsEnabled: {type: 'boolean'},
  },
}

/**
 * P17 Teen Accounts + Family Centre (TikTok Family Pairing / IG Teen
 * Accounts model). Each handler calls requireCapability inline so the
 * Atlas static analysis records these routes as AUTHENTICATED with the
 * right capability (the wrapper form hides the auth call from the
 * analyser). The date of birth itself is never returned except to the
 * owner (GET /v1/accounts/me/age); parents see the age group only.
 *
 * Parent visibility rule (config policy, enforced in the service): a
 * linked parent sees time spent, follows and reports — never DM
 * content (no conversations, no messages, not even message counts).
 */
export async function registerTeenSafetyRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const teenSafety = new TeenSafetyService(db, config.teenSafety)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.get('/v1/safety/capabilities', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const policy = config.teenSafety
    return reply.send(successEnvelope({
      enabled: policy.enabled,
      teenAge: policy.teenAge,
      youngTeenAge: policy.youngTeenAge,
      defaultDailyScreenTimeMinutes: policy.defaultDailyScreenTimeMinutes,
      quietHours: {start: policy.quietHoursStart, end: policy.quietHoursEnd},
      maxParentsPerTeen: policy.maxParentsPerTeen,
      parentCanSee: PARENT_CAN_SEE,
      parentCannotSee: PARENT_CANNOT_SEE,
    }, request.id))
  })

  app.post('/v1/accounts/me/date-of-birth', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['dateOfBirth'],
        properties: {dateOfBirth: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'profile:update')
    if (!auth) return
    try {
      const result = await teenSafety.setDateOfBirth(auth.actorId, (request.body as any)?.dateOfBirth)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not set date of birth')
    }
  })

  app.get('/v1/accounts/me/age', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await teenSafety.getAge(auth.actorId), request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not load age')
    }
  })

  app.get('/v1/safety/me/settings', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await teenSafety.getSettings(auth.actorId), request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not load safety settings')
    }
  })

  app.patch('/v1/safety/me/settings', write({schema: {body: settingsBody}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.updateSettings(auth.actorId, (request.body as any) ?? {}, {byParent: false})
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not update safety settings')
    }
  })

  app.post('/v1/family-centre/links', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['teenHandle'],
        properties: {teenHandle: {type: 'string', minLength: 1, maxLength: 80}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.createLink(auth.actorId, (request.body as any)?.teenHandle)
      return reply.code(201).send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not create family link')
    }
  })

  app.get('/v1/family-centre/links', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await teenSafety.listLinks(auth.actorId), request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not load family links')
    }
  })

  app.post('/v1/family-centre/links/:linkId/accept', write({schema: {params: linkIdParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.acceptLink(auth.actorId, (request.params as any).linkId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not accept family link')
    }
  })

  app.post('/v1/family-centre/links/:linkId/decline', write({schema: {params: linkIdParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.declineLink(auth.actorId, (request.params as any).linkId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not decline family link')
    }
  })

  app.post('/v1/family-centre/links/:linkId/revoke', write({schema: {params: linkIdParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.revokeLink(auth.actorId, (request.params as any).linkId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not revoke family link')
    }
  })

  app.get('/v1/family-centre/children', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({items: await teenSafety.listChildren(auth.actorId)}, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not load linked children')
    }
  })

  app.get('/v1/family-centre/children/:teenActorId/summary', read({schema: {params: teenParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const result = await teenSafety.getChildSummary(auth.actorId, (request.params as any).teenActorId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not load child summary')
    }
  })

  app.patch('/v1/family-centre/children/:teenActorId/limits', write({schema: {params: teenParams, body: settingsBody}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.updateChildLimits(auth.actorId, (request.params as any).teenActorId, (request.body as any) ?? {})
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not update child limits')
    }
  })

  app.post('/v1/family-centre/children/:teenActorId/allow-public-profile', write({
    schema: {
      params: teenParams,
      body: {
        type: 'object', additionalProperties: false, required: ['allowed'],
        properties: {allowed: {type: 'boolean'}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'family-centre:manage')
    if (!auth) return
    try {
      const result = await teenSafety.setAllowPublicProfile(auth.actorId, (request.params as any).teenActorId, (request.body as any)?.allowed)
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      return mapError(reply, error, request.id, 'Could not update public-profile permission')
    }
  })
}
