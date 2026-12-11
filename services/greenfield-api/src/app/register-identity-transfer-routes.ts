import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {IdentityTransferService} from '../domains/identity-transfer/service.js'
import {grantBadge, revokeBadge} from '../domains/identity-transfer/badges.js'
import {requireCapability} from '../security/auth-context.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'UNAUTHENTICATED', 'RATE_LIMITED', 'CAPABILITY_DISABLED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

function mutationsDisabledError(): Error & {code: string} {
  return Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'})
}

/**
 * Identity ownership transfer + profile badges (design sections 3-7).
 *
 *   POST   /v1/me/identities                              create a secondary identity
 *   GET    /v1/me/identities                              my identities (primary first)
 *   GET    /v1/me/identities/:actorId/summary             what an owned identity holds
 *   POST   /v1/me/identities/:actorId/transfers           initiate a transfer (step-up)
 *   GET    /v1/me/identity-transfers/incoming             transfers offered to me
 *   GET    /v1/me/identity-transfers                      my transfers, both directions
 *   POST   /v1/me/identity-transfers/:transferId/accept   accept (step-up, executes section 5)
 *   POST   /v1/me/identity-transfers/:transferId/decline  decline (recipient, terminal)
 *   POST   /v1/me/identity-transfers/:transferId/cancel   cancel (initiator, while pending)
 *   POST   /v1/me/identities/:actorId/publishers          register a publisher to the identity (section 5a)
 *   DELETE /v1/me/identities/:actorId/publishers          convert it back to account ownership
 *   POST   /v1/admin/badges/:badgeId/grant                grant a granted badge (grantor-checked)
 *   POST   /v1/admin/badges/:badgeId/revoke               revoke a badge (grantor-checked)
 *
 * Grantor rule (design section 7): founder is operator-granted and builder
 * is granted by the Builder Programme grantors; both are checked with the
 * admin:moderation capability — the same capability that authorises
 * trusted-verifier organisation review in src/premium/routes.ts. There is
 * deliberately no self-award route.
 */
export async function registerIdentityTransferRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const service = new IdentityTransferService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  const userWrite = async (request: any, reply: any, run: (auth: any) => Promise<unknown>, fallback: string, status = 200) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.code(status).send(successEnvelope(await run(auth), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }
  const userRead = async (request: any, reply: any, run: (auth: any) => Promise<unknown>, fallback: string) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await run(auth), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }

  app.post('/v1/me/identities', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.createIdentity(auth.accountId, request.body ?? {}), 'Unable to create the identity', 201))
  app.get('/v1/me/identities', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listIdentities(auth.accountId), 'Unable to list your identities'))

  app.get('/v1/me/identities/:actorId/summary', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.identitySummary(auth.accountId, request.params.actorId), 'Unable to load what this identity holds'))

  app.post('/v1/me/identities/:actorId/transfers', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!requireStepUp('identity_transfer_initiate', auth, reply, request.id)) return
    try {
      return reply.code(201).send(successEnvelope(await service.initiateTransfer(auth.accountId, request.params.actorId, request.body ?? {}), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to initiate the transfer')
    }
  })

  app.get('/v1/me/identity-transfers/incoming', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listTransfers(auth.accountId, 'incoming'), 'Unable to list incoming transfers'))
  app.get('/v1/me/identity-transfers', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listTransfers(auth.accountId, 'all'), 'Unable to list your transfers'))

  app.post('/v1/me/identity-transfers/:transferId/accept', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!requireStepUp('identity_transfer_accept', auth, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await service.acceptTransfer(auth.accountId, request.params.transferId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to accept the transfer')
    }
  })
  app.post('/v1/me/identity-transfers/:transferId/decline', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.declineTransfer(auth.accountId, request.params.transferId), 'Unable to decline the transfer'))
  app.post('/v1/me/identity-transfers/:transferId/cancel', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.cancelTransfer(auth.accountId, request.params.transferId), 'Unable to cancel the transfer'))

  app.post('/v1/me/identities/:actorId/publishers', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.attachPublisherToIdentity(auth.accountId, request.params.actorId, request.body ?? {}), 'Unable to register the publisher to this identity'))
  app.delete('/v1/me/identities/:actorId/publishers', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.detachPublisherFromIdentity(auth.accountId, request.params.actorId, request.body ?? {}), 'Unable to convert the publisher back to account ownership'))

  const grantorWrite = async (request: any, reply: any, run: (auth: any) => Promise<unknown>, fallback: string) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'admin:moderation')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await run(auth), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }

  app.post('/v1/admin/badges/:badgeId/grant', write(), async (request: any, reply: any) =>
    grantorWrite(request, reply, async (auth) => {
      const body = request.body ?? {}
      if (typeof body.actorId !== 'string' || !body.actorId) throw Object.assign(new Error('actorId is required'), {code: 'VALIDATION_FAILED'})
      const badges = await grantBadge(db, {subjectActorId: body.actorId, badgeId: request.params.badgeId, grantedByAccountId: auth.accountId})
      return {actorId: body.actorId, badges}
    }, 'Unable to grant the badge'))
  app.post('/v1/admin/badges/:badgeId/revoke', write(), async (request: any, reply: any) =>
    grantorWrite(request, reply, async () => {
      const body = request.body ?? {}
      if (typeof body.actorId !== 'string' || !body.actorId) throw Object.assign(new Error('actorId is required'), {code: 'VALIDATION_FAILED'})
      const badges = await revokeBadge(db, {
        subjectActorId: body.actorId,
        badgeId: request.params.badgeId,
        reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'revoked_by_grantor',
      })
      return {actorId: body.actorId, badges}
    }, 'Unable to revoke the badge'))
}
