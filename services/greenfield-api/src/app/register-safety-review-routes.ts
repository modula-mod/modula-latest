import type {FastifyInstance} from 'fastify'

import {requireStepUp} from '../auth/step-up/http.js'
import type {ModulaDb} from '../database/client.js'
import {NotificationBurstCalming} from '../domains/notifications/burst-calming.js'
import {SafetyReviewService} from '../domains/safety-review/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * Finds 471/472.
 *
 * Identity Safety Review: GET the real sharing inventory (people, modules,
 * information, sessions, plus the honest limits), POST an emergency
 * "stop sharing now" reset, POST one selective revoke, GET receipts.
 * Reads and revokes are the calling account only. The emergency reset and
 * selective revoke require recent medium step-up (a stolen idle session
 * must not be able to strip an account, and an emergency must not lock
 * out someone without TOTP). An x-acting-actor header naming another
 * identity is refused: grants are held by the primary identity's account,
 * and silently resetting that while acting as a Page would be a lie.
 * Quick Exit is a client surface, not implemented in this server slice.
 *
 * Burst calming: the identity's opt-in switch, live status and end-now.
 * Coalescing is enforced in the push-enqueue trigger (migration 188).
 */
export async function registerSafetyReviewRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  const safety = new SafetyReviewService(db)
  const calming = new NotificationBurstCalming(db)

  const primaryOnly = (request: any, reply: any, auth: any): boolean => {
    const acting = request.headers['x-acting-actor']
    const value = Array.isArray(acting) ? acting[0] : acting
    if (value && String(value).trim() && String(value).trim() !== auth.actorId) {
      reply.code(statusForError('CONFLICT' as any)).send(failureEnvelope('CONFLICT' as any,
        'Safety review covers your primary identity, which holds the sharing grants. Switch back to it first; Pages and Companies have no separate installs, connections or sessions to reset.',
        request.id))
      return false
    }
    return true
  }

  app.get('/v1/me/safety-review', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || !primaryOnly(request, reply, auth)) return
    try {
      return reply.send(successEnvelope(await safety.review(auth.accountId, auth.sessionId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to load your safety review') }
  })

  app.post('/v1/me/safety-review/stop-sharing-now', options.writeConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || !primaryOnly(request, reply, auth)) return
    if (!options.mutationsAllowed) return reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    if ((request.body as any)?.confirm !== true) {
      return reply.code(statusForError('VALIDATION_FAILED' as any)).send(failureEnvelope('VALIDATION_FAILED' as any,
        'confirm must be true: this revokes every share, module permission, connection and other session at once.', request.id))
    }
    if (!requireStepUp('safety_sharing_reset', auth, reply, request.id)) return
    try {
      return reply.send(successEnvelope({receipt: await safety.emergencyReset(auth.accountId, auth.actorId, auth.sessionId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to stop sharing') }
  })

  app.post('/v1/me/safety-review/revoke', options.writeConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || !primaryOnly(request, reply, auth)) return
    if (!options.mutationsAllowed) return reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    if (!requireStepUp('safety_sharing_reset', auth, reply, request.id)) return
    try {
      const receipt = await safety.revokeOne(auth.accountId, auth.actorId, auth.sessionId, (request.body as any) ?? {})
      if (!receipt) return reply.code(statusForError('NOT_FOUND' as any)).send(failureEnvelope('NOT_FOUND' as any, 'That sharing item was not found or is already stopped', request.id))
      return reply.send(successEnvelope({receipt}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to revoke that item') }
  })

  app.get('/v1/me/safety-review/receipts', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || !primaryOnly(request, reply, auth)) return
    try {
      return reply.send(successEnvelope({receipts: await safety.receipts(auth.accountId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to load safety receipts') }
  })

  app.get('/v1/notifications/burst-calming', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await calming.status(auth.actorId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to load burst calming') }
  })

  app.put('/v1/notifications/burst-calming', options.writeConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!options.mutationsAllowed) return reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    try {
      return reply.send(successEnvelope(await calming.setEnabled(auth.actorId, (request.body as any)?.enabled), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to save burst calming') }
  })

  app.post('/v1/notifications/burst-calming/end', options.writeConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!options.mutationsAllowed) return reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    try {
      return reply.send(successEnvelope(await calming.endNow(auth.actorId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Failed to end burst calming') }
  })
}
