import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {CompanyPagesService} from '../domains/company-pages/service.js'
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
 * Company Pages (design sections 1-6).
 *
 *   POST   /v1/me/identities/:actorId/page        create the page record (owned organisation|team identity)
 *   PATCH  /v1/me/identities/:actorId/page        update page fields (owner or Admin)
 *   DELETE /v1/me/identities/:actorId/page        delete the page record (owner only, step-up page_delete)
 *   GET    /v1/me/pages                           owned + role-held pages (the switcher source of truth)
 *   POST   /v1/pages/:actorId/roles               grant a role (Admin: owner only + step-up page_admin_grant; Editor: owner or Admin)
 *   DELETE /v1/pages/:actorId/roles/:personActorId revoke a role / self-resign
 *   GET    /v1/pages/:actorId/team                manage view (owner/Admin): roles + affiliations incl. pending/hidden
 *   GET    /v1/pages/:actorId/communities         communities + broadcast channels the page owns (section 5)
 *   POST   /v1/pages/:actorId/affiliations        page-side affiliation invite {personHandle, title}
 *   POST   /v1/me/affiliations                    person-side affiliation request {pageHandle, title}
 *   GET    /v1/me/affiliation-invites             affiliation inbox, both directions
 *   GET    /v1/me/affiliations                    the caller's own affiliation rows, all states (person side)
 *   POST   /v1/me/affiliations/:id/accept         the non-initiating side accepts
 *   POST   /v1/me/affiliations/:id/decline        the non-initiating side declines (terminal)
 *   POST   /v1/me/affiliations/:id/revoke         either side revokes
 *   PATCH  /v1/me/affiliations/:id                per-side hide flags
 *
 * Acting-as is not an endpoint: post/comment writes accept the
 * X-Acting-Actor header and resolve it through resolveActingActor in the
 * posts/comments routes (register-routes.ts, register-phase6s-routes.ts).
 */
export async function registerCompanyPagesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const service = new CompanyPagesService(db)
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

  app.post('/v1/me/identities/:actorId/page', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.createPage(auth.accountId, request.params.actorId, request.body ?? {}), 'Unable to create the page', 201))
  app.patch('/v1/me/identities/:actorId/page', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.updatePage(auth.accountId, request.params.actorId, request.body ?? {}), 'Unable to update the page'))

  app.delete('/v1/me/identities/:actorId/page', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!requireStepUp('page_delete', auth, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await service.deletePage(auth.accountId, request.params.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to delete the page')
    }
  })

  app.get('/v1/me/pages', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listMyPages(auth.accountId), 'Unable to list your pages'))

  app.post('/v1/pages/:actorId/roles', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    // Granting an Admin is a privilege escalation over a sellable asset:
    // owner only (service) + strong step-up, mirroring identity_transfer_initiate.
    if ((request.body as any)?.role === 'admin' && !requireStepUp('page_admin_grant', auth, reply, request.id)) return
    try {
      return reply.code(201).send(successEnvelope(await service.grantRole(auth.accountId, request.params.actorId, request.body ?? {}), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to grant the role')
    }
  })
  app.delete('/v1/pages/:actorId/roles/:personActorId', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.revokeRole(auth.accountId, request.params.actorId, request.params.personActorId), 'Unable to revoke the role'))

  app.get('/v1/pages/:actorId/team', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.getTeam(auth.accountId, request.params.actorId), 'Unable to load the page team'))
  app.get('/v1/pages/:actorId/communities', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listPageCommunities(auth.accountId, auth.actorId, request.params.actorId), 'Unable to load the page\u2019s communities'))

  app.post('/v1/pages/:actorId/affiliations', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.inviteAffiliation(auth.accountId, request.params.actorId, request.body ?? {}), 'Unable to invite the affiliation', 201))
  app.post('/v1/me/affiliations', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.requestAffiliation(auth.accountId, request.body ?? {}), 'Unable to request the affiliation', 201))
  app.get('/v1/me/affiliation-invites', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listAffiliationInvites(auth.accountId), 'Unable to list affiliation invites'))
  app.get('/v1/me/affiliations', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listMyAffiliations(auth.accountId), 'Unable to list your affiliations'))
  app.post('/v1/me/affiliations/:id/accept', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.decideAffiliation(auth.accountId, request.params.id, 'accept'), 'Unable to accept the affiliation'))
  app.post('/v1/me/affiliations/:id/decline', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.decideAffiliation(auth.accountId, request.params.id, 'decline'), 'Unable to decline the affiliation'))
  app.post('/v1/me/affiliations/:id/revoke', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.revokeAffiliation(auth.accountId, request.params.id), 'Unable to revoke the affiliation'))
  app.patch('/v1/me/affiliations/:id', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.patchAffiliation(auth.accountId, request.params.id, request.body ?? {}), 'Unable to update the affiliation'))
}
