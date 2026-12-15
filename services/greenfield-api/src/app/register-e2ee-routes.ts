import type {FastifyInstance} from 'fastify'

import type {ModulaDb} from '../database/client.js'
import {E2EE_OPK_LOW_STOCK, E2eeService} from '../domains/e2ee/service.js'
import type {MessagingRealtimeHub} from '../domains/messaging/realtime-hub.js'
import type {MessagingService} from '../domains/messaging/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'CONFLICT' || code === 'INVALID_CURSOR' || code === 'CONVERSATION_ENCRYPTED'
    || code === 'E2EE_SENDER_KEYS_MISSING' || code === 'E2EE_RECIPIENT_KEYS_MISSING' || code === 'E2EE_DEVICE_KEYS_NOT_FOUND') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  reply.log?.error?.({requestId, error: {name: error?.name, message: error?.message}}, fallback)
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

/**
 * P14 E2E DMs: key server (design section 5.3), opaque envelope relay
 * (section 6), disappearing/edit/delete handling (sections 7-8),
 * screenshot-alert relay (section 9, just another envelope kind) and the
 * consented-disclosure report endpoint (section 10.2). Routes are behind
 * the e2ee flag (section 16 rollout: default off until audit), with two
 * deliberate exceptions: switching a chat back to standard and reading
 * its encryption history. Plaintext writes are refused while a chat is
 * e2ee whatever the flag says, so gating the way out on the flag would
 * trap every encrypted chat the day the flag went off.
 */
export async function registerE2eeRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {
    feedConfig: Record<string, any>
    writeConfig: Record<string, any>
    enabled: boolean
    /** Messaging socket hub, so a mode switch reaches the other participant live. */
    hub?: MessagingRealtimeHub
    /** Block-aware active-member recipients, the same list message events use. */
    messaging?: Pick<MessagingService, 'realtimeRecipients'>
  },
): Promise<{sweepExpiredE2eeEnvelopes: () => Promise<number>}> {
  const service = new E2eeService(db)
  const {feedConfig, writeConfig, enabled} = options
  // A real switch fans out as conversation.updated with reason
  // 'encryption': shipped clients already refetch the conversation on
  // that event, where a brand-new event type would be ignored until the
  // next poll. Ids only, as everywhere on the hub; the DTO and the
  // events route carry the state, who and when.
  const publishEncryption = (request: any, conversationId: string, actorId: string, changed: boolean) => {
    if (!changed || !options.hub) return
    const hub = options.hub
    Promise.resolve(options.messaging?.realtimeRecipients(conversationId, actorId, {includeActor: true}) ?? [actorId])
      .then(ids => hub.publish(ids, {type: 'conversation.updated', conversationId, reason: 'encryption'}))
      .catch(error => request.log.warn({error: error?.message, type: 'conversation.updated'}, 'messaging realtime publish failed'))
  }
  const disabled = (reply: any, request: any) => {
    if (enabled) return false
    reply.code(statusForError('CAPABILITY_DISABLED')).send(failureEnvelope('CAPABILITY_DISABLED', 'End-to-end encrypted messages are not available', request.id))
    return true
  }

  app.post('/v1/e2ee/keys', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await service.uploadBundle(auth.actorId, request.body as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to upload keys')
    }
  })

  app.post('/v1/e2ee/keys/rotate', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.rotate(auth.actorId, request.body as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to rotate keys')
    }
  })

  app.get('/v1/e2ee/keys/count', feedConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const q = request.query as {deviceId?: string}
      const remaining = await service.opkCount(auth.actorId, q.deviceId)
      return reply.send(successEnvelope({oneTimePrekeysRemaining: remaining, oneTimePrekeysLow: remaining < E2EE_OPK_LOW_STOCK}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to count keys')
    }
  })

  app.get('/v1/e2ee/keys/:userId', feedConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {userId} = request.params as {userId: string}
    const q = request.query as {consume?: string}
    try {
      // Audit R3: ?consume=false is the non-consuming bundle read used for
      // cheap identity re-verification; the default fetch still consumes
      // one one-time prekey per device for session establishment.
      return reply.send(successEnvelope(await service.fetchBundles(auth.actorId, userId, {consumeOneTimePrekey: q.consume !== 'false'}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to fetch keys')
    }
  })

  app.get('/v1/e2ee/keys/:userId/peek', feedConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {userId} = request.params as {userId: string}
    try {
      // Audit R3, contract route for the native client: the non-consuming
      // bundle read used for cheap identity re-verification. Same response
      // shape as the consuming fetch, but oneTimePrekey is null and the
      // remaining one-time-prekey count does not move.
      return reply.send(successEnvelope(await service.fetchBundles(auth.actorId, userId, {consumeOneTimePrekey: false}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to fetch keys')
    }
  })

  app.get('/v1/e2ee/devices/:userId', feedConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {userId} = request.params as {userId: string}
    try {
      return reply.send(successEnvelope({devices: await service.listDevices(userId)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load devices')
    }
  })

  app.post('/v1/conversations/:id/e2ee/enable', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const result = await service.enableForConversation(auth.actorId, id)
      publishEncryption(request, id, auth.actorId, result.changed)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to enable encryption')
    }
  })

  // The explicit switch back to standard chat. Not behind the e2ee flag
  // (see the registration comment): this is the way out of an encrypted
  // chat, including one trapped with no keys, and it must always work
  // for an active participant. Only this call ever moves a chat to
  // standard; there is no automatic or silent fallback anywhere.
  app.post('/v1/conversations/:id/e2ee/disable', writeConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const result = await service.disableForConversation(auth.actorId, id)
      publishEncryption(request, id, auth.actorId, result.changed)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to switch to standard chat')
    }
  })

  // Who switched this chat, to what and when, for its participants only.
  // Also not flag-gated: the history of a chat switched back to standard
  // stays readable. Clients render these as the in-thread system rows.
  app.get('/v1/conversations/:id/e2ee/events', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await service.listEncryptionEvents(auth.actorId, id), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load encryption history')
    }
  })

  app.post('/v1/conversations/:id/e2ee/envelopes', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.code(201).send(successEnvelope(await service.sendEnvelope(auth.actorId, id, request.body as never, {accountId: auth.accountId}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send encrypted message')
    }
  })

  app.get('/v1/conversations/:id/e2ee/envelopes', feedConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    const q = request.query as {limit?: string; cursor?: string}
    try {
      return reply.send(successEnvelope(await service.listEnvelopes(auth.actorId, id, q.limit, q.cursor), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load encrypted messages')
    }
  })

  app.post('/v1/e2ee/envelopes/:envelopeId/read', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {envelopeId} = request.params as {envelopeId: string}
    try {
      return reply.send(successEnvelope(await service.markRead(auth.actorId, envelopeId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to mark message read')
    }
  })

  app.post('/v1/e2ee/reports/disclosure', writeConfig, async (request, reply) => {
    if (disabled(reply, request)) return
    const auth = requireCapability(request, reply, 'report:create')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await service.createDisclosure(auth.actorId, request.body as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to submit report')
    }
  })

  return {sweepExpiredE2eeEnvelopes: () => service.sweepExpired()}
}
