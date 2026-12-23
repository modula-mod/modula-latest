import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {DeveloperService} from './service.js'
import {PublisherGovernanceService} from './publisher-governance-service.js'
import {DeveloperBuildCoordinator} from './build-coordinator.js'
import {AdminAccountOverviewService} from './admin-account-overview-service.js'
import {GreenfieldGubicService} from '../modules/gubic-service.js'
import {requireStepUp} from '../auth/step-up/http.js'

export async function registerDeveloperRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>},
) {
  const developers = new DeveloperService(db, config)
  const accountOverview = new AdminAccountOverviewService(db, config)
  const governance = new PublisherGovernanceService(db, config)
  const builds = new DeveloperBuildCoordinator(db)
  const gubic = new GreenfieldGubicService(db, config)
  const authenticate = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    return auth
  }
  const action = (handler: (accountId: string, request: any) => Promise<unknown>, created = false, sensitive = false) => async (request: any, reply: any) => {
    const auth = await authenticate(request, reply)
    if (!auth) return
    if (sensitive && !requireStepUp('publisher_governance_admin', auth, reply, request.id)) return
    try {
      return reply.code(created ? 201 : 200).send(successEnvelope(await handler(auth.accountId, request), request.id))
    } catch (error: any) {
      const code = ['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(error?.code) ? error.code : 'SERVER_ERROR'
      return reply.code(statusForError(code)).send(failureEnvelope(code, code === 'SERVER_ERROR' ? 'Developer operation failed' : error.message, request.id))
    }
  }

  app.get('/v1/developer/board', routeConfig.profileConfig, action((accountId) => developers.board(accountId)))
  app.get('/v1/developer/publishers', routeConfig.profileConfig, action((accountId) => developers.listOwnPublishers(accountId)))
  app.get('/v1/developer/signing-grants', routeConfig.profileConfig, action((accountId) => developers.listOwnSigningGrants(accountId)))
  app.put('/v1/developer/profile', routeConfig.writeConfig, action((accountId, request) => developers.upsertProfile(accountId, request.body ?? {})))
  app.post('/v1/developer/organisations', routeConfig.writeConfig, action((accountId, request) => developers.createOrganisation(accountId, request.body ?? {}), true))
  app.post('/v1/developer/organisations/:organisationId/members', routeConfig.writeConfig, action((accountId, request) => developers.inviteOrganisationMember(accountId, String(request.params.organisationId), request.body ?? {}), true))
  app.post('/v1/developer/organisations/:organisationId/invitations/accept', routeConfig.writeConfig, action((accountId, request) => developers.acceptOrganisationInvitation(accountId, String(request.params.organisationId))))
  app.post('/v1/developer/publishers', routeConfig.writeConfig, action((accountId, request) => developers.createPublisher(accountId, request.body ?? {}), true))
  app.post('/v1/developer/publishers/:publisherId/namespaces', routeConfig.writeConfig, action((accountId, request) => developers.claimNamespace(accountId, String(request.params.publisherId), request.body?.namespace), true))
  app.post('/v1/developer/agreements/:agreementId/:version/accept', routeConfig.writeConfig, action((accountId, request) => developers.acceptAgreement(accountId, String(request.params.agreementId), String(request.params.version), String(request.body?.documentHash ?? '')), true))
  app.post('/v1/developer/programme/enrol', routeConfig.writeConfig, action((accountId) => developers.enrol(accountId), true))
  app.patch('/v1/admin/developer/programme/:accountId', routeConfig.writeConfig, action((operatorAccountId, request) => governance.setProgrammeState(operatorAccountId, String(request.params.accountId), String(request.body?.state), request.body?.reason), false, true))
  app.get('/v1/admin/developer/programme', routeConfig.profileConfig, action((operatorAccountId, request) => developers.listProgrammeEnrolments(operatorAccountId, request.query ?? {})))
  app.get('/v1/admin/developer/signing-recovery', {
    ...routeConfig.profileConfig,
    onSend: async (_request, reply, payload) => {
      reply.header('Cache-Control', 'private, no-store')
      return payload
    },
  }, action((operatorId, request) => accountOverview.signingRecovery(operatorId, request.id), false, true))
  app.post('/v1/admin/developer/accounts/lookup', routeConfig.writeConfig,
    action((operatorAccountId, request) => accountOverview.byHandle(operatorAccountId, request.body?.handle), false, true))
  app.post('/v1/admin/developer/accounts/:accountId/profile', routeConfig.writeConfig,
    action((operatorId, request) => accountOverview.createProfile(operatorId, String(request.params.accountId), request.body, request.id), true, true))
  app.get('/v1/admin/developer/organisations', routeConfig.profileConfig, action((operatorAccountId, request) => developers.listAdminOrganisations(operatorAccountId, request.query ?? {})))
  app.get('/v1/admin/developer/publishers', routeConfig.profileConfig, action((operatorAccountId, request) => developers.listAdminPublishers(operatorAccountId, request.query ?? {})))
  app.post('/v1/admin/developer/publishers/:publisherId/owners', routeConfig.writeConfig, action((operatorAccountId, request) => governance.linkPublisherOwner(operatorAccountId, String(request.params.publisherId), request.body ?? {}), true, true))
  app.get('/v1/admin/developer/products', routeConfig.profileConfig, action((operatorAccountId, request) => developers.listAdminProducts(operatorAccountId, request.query ?? {})))
  app.get('/v1/admin/developer/codes', routeConfig.profileConfig, action((operatorAccountId, request) => developers.listAdminInstallCodes(operatorAccountId, request.query ?? {})))
  app.post('/v1/admin/developer/codes/:codeId/revoke', routeConfig.writeConfig, action((operatorAccountId, request) => developers.revokeInstallCodeAsAdmin(operatorAccountId, String(request.params.codeId))))
  app.post('/v1/admin/developer/namespaces/:namespace/verify', routeConfig.writeConfig, action((operatorAccountId, request) => governance.verifyNamespace(operatorAccountId, String(request.params.namespace), request.body?.reason), false, true))
  app.get('/v1/admin/developer/product-governance', routeConfig.profileConfig,
    action((operatorAccountId, request) => governance.listRequests(operatorAccountId, String(request.query?.publisherId ?? ''))))
  app.post('/v1/admin/developer/product-governance/:requestId/decide', routeConfig.writeConfig,
    action((operatorAccountId, request) => governance.decide(operatorAccountId, String(request.params.requestId), request.body?.approve, request.body?.reason), false, true))
  app.post('/v1/admin/developer/products/:productId/sources/:sourceId/verify-signing', routeConfig.writeConfig,
    action((operatorAccountId, request) => governance.verifyGithubSource(operatorAccountId, String(request.params.productId), String(request.params.sourceId), request.body?.reason), false, true))
  app.put('/v1/admin/developer/build-services/:serviceId', routeConfig.writeConfig, action((operatorAccountId, request) => developers.registerBuildService(operatorAccountId, {...(request.body ?? {}), serviceId: String(request.params.serviceId)})))
  app.put('/v1/developer/gubic/games/:gameId', routeConfig.writeConfig, action((accountId, request) => gubic.upsertCatalogueEntry(accountId, String(request.params.gameId), request.body ?? {})))
  app.post('/v1/admin/gubic/games/:gameId/review', routeConfig.writeConfig, action((accountId, request) => gubic.reviewCatalogueEntry(accountId, String(request.params.gameId), request.body ?? {})))
  app.get('/v1/developer/products', routeConfig.profileConfig, action((accountId) => developers.listProducts(accountId)))
  app.post('/v1/developer/products', routeConfig.writeConfig, action((accountId, request) => developers.createProduct(accountId, request.body ?? {}), true))
  app.get('/v1/developer/products/:productId', routeConfig.profileConfig, action((accountId, request) => developers.productDetail(accountId, String(request.params.productId))))
  app.patch('/v1/developer/products/:productId', routeConfig.writeConfig, action((accountId, request) => developers.updateProductListing(accountId, String(request.params.productId), request.body ?? {})))
  app.post('/v1/developer/products/:productId/sources', routeConfig.writeConfig, action((accountId, request) => developers.connectSource(accountId, String(request.params.productId), request.body ?? {}), true))
  app.post('/v1/developer/products/:productId/governance-requests', routeConfig.writeConfig,
    action((accountId, request) => governance.requestProduct(accountId, String(request.params.productId),
      String(request.body?.action) as 'ACTIVATE' | 'SUSPEND' | 'TRANSFER', request.body?.recipientAccountId, request.body?.reason), true))
  app.post('/v1/developer/product-transfers/:requestId/accept', routeConfig.writeConfig,
    action((accountId, request) => governance.acceptTransfer(accountId, String(request.params.requestId))))
  app.post('/v1/developer/products/:productId/builds', routeConfig.writeConfig, action((accountId, request) => developers.requestBuild(accountId, String(request.params.productId), request.body ?? {}), true))
  app.post('/v1/developer/products/:productId/releases', routeConfig.writeConfig, action((accountId, request) => developers.createRelease(accountId, String(request.params.productId), request.body ?? {}), true))
  app.post('/v1/developer/products/:productId/test-groups', routeConfig.writeConfig, action((accountId, request) => developers.createTestGroup(accountId, String(request.params.productId), request.body ?? {}), true))
  app.put('/v1/developer/products/:productId/releases/:releaseId/test-groups/:testGroupId', routeConfig.writeConfig, action((accountId, request) => developers.assignReleaseTestGroup(accountId, String(request.params.productId), String(request.params.releaseId), String(request.params.testGroupId))))
  app.post('/v1/developer/products/:productId/reviews', routeConfig.writeConfig, action((accountId, request) => developers.submitReview(accountId, String(request.params.productId), request.body ?? {}), true))
  app.post('/v1/developer/products/:productId/codes', routeConfig.writeConfig, action((accountId, request) => developers.issueInstallCode(accountId, String(request.params.productId), request.body ?? {}), true))
  app.get('/v1/developer/products/:productId/codes', routeConfig.profileConfig, action((accountId, request) => developers.listProductInstallCodes(accountId, String(request.params.productId), request.query ?? {})))
  app.post('/v1/developer/products/:productId/redeem', routeConfig.writeConfig, action((accountId, request) => developers.redeemInstallCode(accountId, String(request.params.productId), request.body ?? {})))
  app.delete('/v1/developer/products/:productId/codes/:codeId', routeConfig.writeConfig, action((accountId, request) => developers.revokeInstallCode(accountId, String(request.params.productId), String(request.params.codeId))))

  const internal = (handler: (serviceId: string, payload: any) => Promise<unknown>) => async (request: any, reply: any) => {
    try {
      if (request.headers.authorization) return reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'RAW_USER_BEARER_REJECTED: bearer credentials are not accepted by build service routes', request.id))
      const serviceId = String(request.headers['x-modula-service-id'] ?? '')
      const signature = String(request.headers['x-modula-service-signature'] ?? '')
      const payload = request.params?.buildId ? {...(request.body ?? {}), buildId: String(request.params.buildId)} : (request.body ?? {})
      await builds.authenticate(serviceId, signature, payload)
      return reply.code(200).send(successEnvelope(await handler(serviceId, payload), request.id))
    } catch (error: any) {
      const code = ['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND'].includes(error?.code) ? error.code : 'SERVER_ERROR'
      return reply.code(statusForError(code)).send(failureEnvelope(code, code === 'SERVER_ERROR' ? 'Build coordination failed' : error.message, request.id))
    }
  }
  app.post('/v1/internal/build-service/claims', routeConfig.writeConfig, internal((serviceId, payload) => builds.claim(serviceId, payload)))
  app.post('/v1/internal/build-service/builds/:buildId/result', routeConfig.writeConfig, internal((serviceId, payload) => builds.recordResult(serviceId, payload)))
}
