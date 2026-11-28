import type {FastifyInstance} from 'fastify'

import type {ModulaDb} from '../database/client.js'
import {PushDeviceService, PushPreferencesService} from '../domains/push/service.js'
import {validateWebPushSubscription, WebPushSubscriptionService} from '../domains/push/web-push.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const subscriptionBody = {
  type: 'object',
  additionalProperties: false,
  required: ['endpoint', 'keys'],
  properties: {
    endpoint: {type: 'string', minLength: 1, maxLength: 2000},
    keys: {
      type: 'object',
      additionalProperties: false,
      required: ['p256dh', 'auth'],
      properties: {
        p256dh: {type: 'string', minLength: 1, maxLength: 200},
        auth: {type: 'string', minLength: 1, maxLength: 100},
      },
    },
    userAgent: {type: 'string', maxLength: 512},
  },
}

const unsubscribeBody = {
  type: 'object',
  additionalProperties: false,
  required: ['endpoint'],
  properties: {
    endpoint: {type: 'string', minLength: 1, maxLength: 2000},
  },
}

const deviceBody = {
  type: 'object',
  additionalProperties: false,
  required: ['token'],
  properties: {
    token: {type: 'string', minLength: 64, maxLength: 220},
    platform: {type: 'string', enum: ['ios']},
    environment: {type: 'string', enum: ['development', 'production']},
    bundleId: {type: 'string', maxLength: 200},
    appVersion: {type: 'string', maxLength: 40},
    deviceName: {type: 'string', maxLength: 120},
    locale: {type: 'string', maxLength: 35},
    timezone: {type: 'string', maxLength: 64},
  },
}

/**
 * APNs push: device registration and per-actor push preferences.
 *   POST   /v1/push/devices           register/refresh a device token
 *   GET    /v1/push/devices           list my active devices
 *   DELETE /v1/push/devices/:token    unregister (sign out / opt out)
 *   GET    /v1/push/preferences       push toggles + quiet hours
 *   PATCH  /v1/push/preferences       partial update (optimistic version)
 */
export async function registerPushRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {bundleId: string; profileConfig: Record<string, any>; writeConfig: Record<string, any>; webPushVapidPublicKey: string | null},
): Promise<void> {
  const devices = new PushDeviceService(db, options.bundleId)
  const preferences = new PushPreferencesService(db)
  const webPush = new WebPushSubscriptionService(db)

  app.post('/v1/push/devices', {...options.writeConfig, schema: {body: deviceBody}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const device = await devices.register(auth, (request.body ?? {}) as Record<string, unknown>)
      return reply.code(201).send(successEnvelope({device}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to register device')
    }
  })

  app.get('/v1/push/devices', options.profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({devices: await devices.list(auth.actorId)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list devices')
    }
  })

  app.delete('/v1/push/devices/:token', {
    ...options.writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['token'], properties: {token: {type: 'string', minLength: 64, maxLength: 220}}}},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {token} = request.params as {token: string}
      const removed = await devices.unregister(auth.actorId, token)
      return reply.send(successEnvelope({removed}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to unregister device')
    }
  })

  app.get('/v1/push/preferences', options.profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await preferences.get(auth.actorId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load push preferences')
    }
  })

  app.patch('/v1/push/preferences', options.writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await preferences.patch(auth.actorId, (request.body ?? {}) as Record<string, unknown>), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update push preferences')
    }
  })

  app.post('/v1/push/web-subscriptions', {...options.writeConfig, schema: {body: subscriptionBody}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const subscription = await webPush.subscribe(auth, validateWebPushSubscription(request.body ?? {}))
      return reply.code(201).send(successEnvelope({subscription}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to register web push subscription')
    }
  })

  app.get('/v1/push/web-subscriptions', options.profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({subscriptions: await webPush.list(auth.actorId)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list web push subscriptions')
    }
  })

  app.delete('/v1/push/web-subscriptions', {...options.writeConfig, schema: {body: unsubscribeBody}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {endpoint} = request.body as {endpoint: string}
      const removed = await webPush.unsubscribe(auth.actorId, endpoint)
      return reply.send(successEnvelope({removed}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to unregister web push subscription')
    }
  })

  app.get('/v1/push/web-push/public-key', async (request, reply) => {
    const publicKey = options.webPushVapidPublicKey
    if (!publicKey) return reply.code(statusForError('CAPABILITY_UNAVAILABLE')).send(failureEnvelope('CAPABILITY_UNAVAILABLE', 'Web Push is not configured', request.id))
    return reply.send(successEnvelope({publicKey}, request.id))
  })
}
