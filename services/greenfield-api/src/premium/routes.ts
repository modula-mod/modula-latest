import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {requireAuth, requireCapability} from '../security/auth-context.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {ImpersonationService} from './impersonation.js'
import {PaidVerifiedTierService} from './paid-verified-tier.js'
import {TrustedVerifierService} from './trusted-verifiers.js'
import {verificationTiers} from './verification-tiers.js'
import {UnavailableVerifiedBillingProvider, type VerifiedBillingProvider} from './verified-billing.js'
import {PremiumAppleService} from './apple-service.js'
import {createPremiumAppleVerifier, type PremiumAppleVerifier} from './apple-verifier.js'
import {PremiumService} from './service.js'
import {VerificationService} from './verification-service.js'

const KNOWN = new Set(['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPABILITY_UNAVAILABLE'])

function rejectUnknownBody(allowed: string[]) {
  const fields = new Set(allowed)
  return async (request: any, reply: any) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return
    const unknown = Object.keys(request.body).filter(key => !fields.has(key))
    if (unknown.length > 0) {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id))
    }
  }
}

function rejectUnknownQuery(allowed: string[]) {
  const fields = new Set(allowed)
  return async (request: any, reply: any) => {
    const unknown = Object.keys(request.query ?? {}).filter(key => !fields.has(key))
    if (unknown.length > 0) {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', `Unknown query field: ${unknown[0]}`, request.id))
    }
  }
}

/** Review responses carry applicant statements: never cached, errors included. */
async function noStore(_request: any, reply: any) {
  reply.header('Cache-Control', 'no-store')
}

function fail(reply: any, error: any, requestId: string, fallback: string) {
  const code = KNOWN.has(error?.code) ? error.code : 'SERVER_ERROR'
  return reply.code(statusForError(code)).send(failureEnvelope(code, code === 'SERVER_ERROR' ? fallback : error.message, requestId))
}

export async function registerPremiumRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>},
  dependencies: {appleVerifier?: PremiumAppleVerifier | null; verifiedBillingProvider?: VerifiedBillingProvider | null} = {},
) {
  const appleVerifier = dependencies.appleVerifier === undefined ? createPremiumAppleVerifier(config) : dependencies.appleVerifier
  const apple = new PremiumAppleService(db, appleVerifier)
  const premium = new PremiumService(db, config.environment !== 'production', () => apple.purchaseStatus())
  // P19: the billing provider is P2's to wire. Until then enrolment fails
  // closed with CAPABILITY_UNAVAILABLE naming the P2 dependency.
  const verifiedBillingProvider = dependencies.verifiedBillingProvider ?? new UnavailableVerifiedBillingProvider()
  const paidTier = new PaidVerifiedTierService(db, verifiedBillingProvider, config.premium.verificationPaidTierBillingEnabled)
  const impersonation = new ImpersonationService(db)
  const trustedVerifiers = new TrustedVerifierService(db)
  const verification = new VerificationService(db, {paidTier, impersonation, trustedVerifiers, syntheticDecisions: !config.premium.verificationAdminEnabled})

  // L14: the capabilities probe is registered unconditionally — exactly
  // like GET /v1/messaging/capabilities — so a client can always learn
  // whether premium is live instead of guessing from a 404 on the gated
  // routes below. The probe itself reveals only the server flags.
  app.get('/v1/premium/capabilities', routeConfig.profileConfig, async (request, reply) => {
    if (!requireAuth(request, reply)) return
    return reply.header('Cache-Control', 'no-store').send(successEnvelope({
      enabled: config.premium.enabled,
      verificationEnabled: config.premium.verificationEnabled,
      schemaVersion: 1,
    }, request.id))
  })

  if (config.premium.enabled) {
    await apple.syncAdapterRegistration()
    app.get('/v1/premium/tiers', routeConfig.profileConfig, async (request, reply) => {
      if (!requireAuth(request, reply)) return
      try { return reply.header('Cache-Control', 'no-store').send(successEnvelope(await premium.catalogue(), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load membership tiers') }
    })

    app.get('/v1/me/membership', routeConfig.profileConfig, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.header('Cache-Control', 'no-store').send(successEnvelope(await premium.membership(auth.accountId, auth.actorId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load membership') }
    })

    app.get('/v1/me/entitlements', routeConfig.profileConfig, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.header('Cache-Control', 'no-store').send(successEnvelope(await premium.effectiveEntitlements(auth.accountId, auth.actorId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to evaluate entitlements') }
    })

    app.get('/v1/me/entitlements/:capabilityId', {
      ...routeConfig.profileConfig,
      schema: {params: {type: 'object', additionalProperties: false, required: ['capabilityId'], properties: {capabilityId: {type: 'string', pattern: '^[a-z][a-z0-9_]{2,79}$'}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.header('Cache-Control', 'no-store').send(successEnvelope(await premium.feature(auth.accountId, auth.actorId, (request.params as {capabilityId: string}).capabilityId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to evaluate feature') }
    })

    app.patch('/v1/me/membership/badge-visibility', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody(['visible']),
      schema: {body: {type: 'object', additionalProperties: false, required: ['visible'], properties: {visible: {type: 'boolean'}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try {
        const visible = (request.body as {visible?: unknown} | undefined)?.visible
        if (typeof visible !== 'boolean') throw Object.assign(new Error('visible must be boolean'), {code: 'VALIDATION_FAILED'})
        return reply.header('Cache-Control', 'no-store').send(successEnvelope(await premium.setBadgeVisibility(auth.accountId, auth.actorId, visible), request.id))
      } catch (error) { return fail(reply, error, request.id, 'Unable to update badge visibility') }
    })

    app.post('/v1/me/membership/apple-purchase-context', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody([]),
      schema: {body: {type: 'object', additionalProperties: false, maxProperties: 0}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.header('Cache-Control', 'no-store').send(successEnvelope(await apple.purchaseContext(auth.accountId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to initialize Apple sandbox purchase') }
    })

    app.post('/v1/premium/apple/transactions', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody(['signedTransaction']),
      schema: {body: {type: 'object', additionalProperties: false, required: ['signedTransaction'], properties: {signedTransaction: {type: 'string', minLength: 16, maxLength: 200_000}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try {
        const signedTransaction = (request.body as {signedTransaction: string}).signedTransaction
        return reply.header('Cache-Control', 'no-store').send(successEnvelope(await apple.submitTransaction(auth.accountId, signedTransaction), request.id))
      } catch (error) { return fail(reply, error, request.id, 'Unable to verify Apple sandbox transaction') }
    })

    app.post('/v1/premium/apple/notifications', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody(['signedPayload']),
      schema: {body: {type: 'object', additionalProperties: false, required: ['signedPayload'], properties: {signedPayload: {type: 'string', minLength: 16, maxLength: 200_000}}}},
    }, async (request, reply) => {
      try {
        const signedPayload = (request.body as {signedPayload: string}).signedPayload
        return reply.header('Cache-Control', 'no-store').send(successEnvelope(await apple.processNotification(signedPayload), request.id))
      } catch (error) { return fail(reply, error, request.id, 'Unable to verify Apple sandbox notification') }
    })

    if (config.premium.qaAssignmentsEnabled) {
      app.put('/v1/admin/qa/premium/:handle', {
        ...routeConfig.writeConfig,
        preValidation: rejectUnknownBody(['tier', 'subscriptionStatus', 'effectiveAt', 'expiresAt', 'membershipSince']),
        schema: {
          params: {type: 'object', additionalProperties: false, required: ['handle'], properties: {handle: {type: 'string', minLength: 1, maxLength: 80}}},
          body: {type: 'object', additionalProperties: false, required: ['tier'], properties: {
            tier: {type: 'string', enum: ['core', 'plus', 'horizon', 'horizon_plus', 'studio']},
            subscriptionStatus: {type: 'string', enum: ['active', 'expired', 'revoked', 'downgraded']},
            effectiveAt: {type: 'string', format: 'date-time'},
            expiresAt: {type: 'string', format: 'date-time'},
            membershipSince: {type: 'string', format: 'date-time'},
          }},
        },
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:ops'); if (!auth) return
        const header = request.headers['idempotency-key']
        if (typeof header !== 'string' || header.trim().length < 8) return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Idempotency-Key of at least 8 characters is required', request.id))
        try { return reply.send(successEnvelope(await premium.assignQaFixture(auth.actorId, (request.params as {handle: string}).handle, (request.body ?? {}) as Record<string, unknown>, header.trim()), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to assign QA membership') }
      })

      app.put('/v1/admin/qa/premium/apple-products/:productId', {
        ...routeConfig.writeConfig,
        preValidation: rejectUnknownBody(['tier', 'billingPeriod', 'state']),
        schema: {
          params: {type: 'object', additionalProperties: false, required: ['productId'], properties: {productId: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{2,159}$'}}},
          body: {type: 'object', additionalProperties: false, required: ['tier', 'billingPeriod'], properties: {
            tier: {type: 'string', enum: ['plus', 'horizon', 'horizon_plus', 'studio']},
            billingPeriod: {type: 'string', enum: ['monthly', 'annual']},
            state: {type: 'string', enum: ['active', 'disabled']},
          }},
        },
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:ops'); if (!auth) return
        try {
          const productId = (request.params as {productId: string}).productId
          return reply.header('Cache-Control', 'no-store').send(successEnvelope(await apple.configureProduct(auth.actorId, productId, (request.body ?? {}) as Record<string, unknown>), request.id))
        } catch (error) { return fail(reply, error, request.id, 'Unable to configure Apple sandbox product') }
      })
    }
  }

  if (config.premium.verificationEnabled) {
    app.get('/v1/me/verification', routeConfig.profileConfig, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope(await verification.me(auth.accountId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load verification') }
    })

    app.post('/v1/me/verification/applications', routeConfig.writeConfig, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.code(201).send(successEnvelope(await verification.createApplication(auth.accountId, auth.actorId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to create verification application') }
    })

    app.post('/v1/me/verification/applications/:applicationId/appeals', {
      ...routeConfig.writeConfig,
      schema: {params: {type: 'object', additionalProperties: false, required: ['applicationId'], properties: {applicationId: {type: 'string', minLength: 10, maxLength: 80}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.code(201).send(successEnvelope(await verification.createAppeal(auth.accountId, auth.actorId, (request.params as {applicationId: string}).applicationId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to create verification appeal') }
    })

    // P19 — public verification tiers. No auth: this is the directory
    // clients render before anyone signs in.
    app.get('/v1/verification/tiers', routeConfig.profileConfig, async (request, reply) => {
      try { return reply.send(successEnvelope({schemaVersion: 1, tiers: verificationTiers(paidTier.billingBlock())}, request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load verification tiers') }
    })

    // P19 — public trusted-verifier directory. No auth, same as profiles.
    app.get('/v1/verification/trusted-verifiers', routeConfig.profileConfig, async (request, reply) => {
      try { return reply.send(successEnvelope({schemaVersion: 1, organisations: await trustedVerifiers.listPublicOrgs()}, request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load trusted verifier organisations') }
    })

    app.get('/v1/verification/trusted-verifiers/:orgId', {
      ...routeConfig.profileConfig,
      schema: {params: {type: 'object', additionalProperties: false, required: ['orgId'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}}}},
    }, async (request, reply) => {
      try { return reply.send(successEnvelope({schemaVersion: 1, ...(await trustedVerifiers.getPublicOrg((request.params as {orgId: string}).orgId))}, request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load trusted verifier organisation') }
    })

    // P19 — an active member verifies an account on the org's behalf.
    app.post('/v1/verification/trusted-verifiers/:orgId/verifications', {
      ...routeConfig.writeConfig,
      schema: {params: {type: 'object', additionalProperties: false, required: ['orgId'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.code(201).send(successEnvelope(await trustedVerifiers.grantVerification(auth.actorId, auth.accountId, (request.params as {orgId: string}).orgId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to verify account') }
    })

    app.post('/v1/verification/trusted-verifiers/:orgId/verifications/:verificationId/revoke', {
      ...routeConfig.writeConfig,
      schema: {params: {type: 'object', additionalProperties: false, required: ['orgId', 'verificationId'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}, verificationId: {type: 'string', minLength: 10, maxLength: 80}}}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope(await trustedVerifiers.revokeGrant(auth.actorId, auth.accountId, (request.params as {orgId: string}).orgId, (request.params as {verificationId: string}).verificationId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to revoke verification') }
    })

    // P19 — impersonation monitoring: alerts for the caller's verified account.
    app.get('/v1/me/verification/impersonation-alerts', routeConfig.profileConfig, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope({schemaVersion: 1, alerts: await impersonation.listAlerts(auth.accountId)}, request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load impersonation alerts') }
    })

    app.post('/v1/me/verification/impersonation-alerts/scan', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody([]),
      schema: {body: {type: 'object', additionalProperties: false, maxProperties: 0}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope({schemaVersion: 1, ...(await impersonation.scan(auth.accountId))}, request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to scan for impersonation') }
    })

    app.post('/v1/me/verification/impersonation-reports', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody(['impersonatedHandle', 'suspectHandle', 'statement']),
      schema: {body: {type: 'object', additionalProperties: false, required: ['impersonatedHandle', 'suspectHandle', 'statement'], properties: {
        impersonatedHandle: {type: 'string', minLength: 1, maxLength: 80},
        suspectHandle: {type: 'string', minLength: 1, maxLength: 80},
        statement: {type: 'string', minLength: 1, maxLength: 1000},
      }}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.code(201).send(successEnvelope(await impersonation.createReport(auth.accountId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to report impersonation') }
    })

    // P19 — paid verified tier enrolment. Fails closed with 503 naming the
    // P2 billing dependency until P2 wires a provider. Grants nothing: the
    // tier is granted only when P2 confirms payment.
    app.post('/v1/me/verification/paid-tier/enroll', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody(['successUrl', 'cancelUrl']),
      schema: {body: {type: 'object', additionalProperties: false, properties: {
        successUrl: {type: 'string', minLength: 1, maxLength: 500},
        cancelUrl: {type: 'string', minLength: 1, maxLength: 500},
      }}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope(await paidTier.enroll(auth.accountId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to start paid verified enrolment') }
    })

    app.post('/v1/me/verification/paid-tier/cancel', {
      ...routeConfig.writeConfig,
      preValidation: rejectUnknownBody([]),
      schema: {body: {type: 'object', additionalProperties: false, maxProperties: 0}},
    }, async (request, reply) => {
      const auth = requireAuth(request, reply); if (!auth) return
      try { return reply.send(successEnvelope(await paidTier.cancel(auth.accountId, auth.actorId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to cancel paid verified tier') }
    })

    // Production verification review (verify.modula.digital). Registered
    // whenever verification itself is enabled — never behind the QA flag —
    // and fail-closed: only the dedicated verification:review capability
    // (MODULA_VERIFICATION_REVIEWER_HANDLES) reaches any of these routes,
    // broad admin handles included. Transitions additionally need recent
    // medium authentication. Appeals are explicitly out of v1, and no
    // notification is sent on a decision yet.
    app.get('/v1/admin/verification/applications', {
      ...routeConfig.profileConfig,
      onRequest: noStore,
      preValidation: rejectUnknownQuery(['state', 'limit', 'cursor']),
      schema: {querystring: {type: 'object', additionalProperties: false, properties: {
        state: {type: 'string', enum: ['pending', 'under_review', 'verified', 'paused', 'denied', 'revoked']},
        limit: {type: 'string', pattern: '^(100|[1-9][0-9]?)$'},
        cursor: {type: 'string', minLength: 1, maxLength: 512, pattern: '^[A-Za-z0-9_-]+$'},
      }}},
    }, async (request, reply) => {
      const auth = requireCapability(request, reply, 'verification:review'); if (!auth) return
      try { return reply.send(successEnvelope(await verification.reviewListApplications(auth.accountId, (request.query ?? {}) as Record<string, unknown>), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to list verification applications') }
    })

    app.get('/v1/admin/verification/applications/:applicationId', {
      ...routeConfig.profileConfig,
      onRequest: noStore,
      schema: {params: {type: 'object', additionalProperties: false, required: ['applicationId'], properties: {applicationId: {type: 'string', minLength: 10, maxLength: 80}}}},
    }, async (request, reply) => {
      const auth = requireCapability(request, reply, 'verification:review'); if (!auth) return
      try { return reply.send(successEnvelope(await verification.reviewApplicationDetail(auth.accountId, (request.params as {applicationId: string}).applicationId), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to load verification application') }
    })

    app.post('/v1/admin/verification/applications/:applicationId/transitions', {
      ...routeConfig.writeConfig,
      onRequest: noStore,
      preValidation: rejectUnknownBody(['action', 'reason', 'reverificationDueAt', 'expectedRevision']),
      schema: {
        params: {type: 'object', additionalProperties: false, required: ['applicationId'], properties: {applicationId: {type: 'string', minLength: 10, maxLength: 80}}},
        body: {type: 'object', additionalProperties: false, required: ['action', 'expectedRevision'], properties: {
          action: {type: 'string', enum: ['start_review', 'approve', 'deny', 'pause', 'resume', 'reopen', 'revoke']},
          reason: {type: ['string', 'null'], maxLength: 1000},
          reverificationDueAt: {type: ['string', 'null'], maxLength: 64},
          expectedRevision: {type: 'integer', minimum: 1},
        }},
      },
    }, async (request, reply) => {
      const auth = requireCapability(request, reply, 'verification:review'); if (!auth) return
      if (!requireStepUp('verification_review', auth, reply, request.id)) return
      try { return reply.send(successEnvelope(await verification.reviewTransition({accountId: auth.accountId, actorId: auth.actorId}, (request.params as {applicationId: string}).applicationId, (request.body ?? {}) as Record<string, unknown>, request.id), request.id)) }
      catch (error) { return fail(reply, error, request.id, 'Unable to review verification application') }
    })

    // The review surface registers under either gate: the QA flag (synthetic
    // decisions, refused in production) or the production admin flag (real
    // decisions). Paths keep their historical `qa` segment; the gate is what
    // productionises them.
    if (config.premium.verificationQaReviewEnabled || config.premium.verificationAdminEnabled) {
      app.get('/v1/admin/qa/verification/applications', routeConfig.profileConfig, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        try { return reply.send(successEnvelope(await verification.listApplications((request.query as {state?: string}).state), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to list verification applications') }
      })

      app.get('/v1/admin/qa/verification/applications/:applicationId', {
        ...routeConfig.profileConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['applicationId'], properties: {applicationId: {type: 'string', minLength: 10, maxLength: 80}}}},
      }, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        try { return reply.send(successEnvelope(await verification.getApplicationForAdmin((request.params as {applicationId: string}).applicationId), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to load verification application') }
      })

      app.get('/v1/admin/qa/verification/appeals', routeConfig.profileConfig, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        try { return reply.send(successEnvelope(await verification.listAppeals((request.query as {state?: string}).state), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to list verification appeals') }
      })

      app.get('/v1/admin/qa/verification/events', routeConfig.profileConfig, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        const query = request.query as {applicationId?: string; accountId?: string; limit?: string}
        try { return reply.send(successEnvelope(await verification.listEvents({applicationId: query.applicationId, accountId: query.accountId, limit: query.limit === undefined ? undefined : Number(query.limit)}), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to list verification events') }
      })

      app.post('/v1/admin/qa/verification/applications/:applicationId/transitions', {
        ...routeConfig.writeConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['applicationId'], properties: {applicationId: {type: 'string', minLength: 10, maxLength: 80}}}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.send(successEnvelope(await verification.transition(auth.actorId, (request.params as {applicationId: string}).applicationId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to review verification application') }
      })

      app.post('/v1/admin/qa/verification/appeals/:appealId/transitions', {
        ...routeConfig.writeConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['appealId'], properties: {appealId: {type: 'string', minLength: 10, maxLength: 80}}}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.send(successEnvelope(await verification.transitionAppeal(auth.actorId, (request.params as {appealId: string}).appealId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to review verification appeal') }
      })

      // P19 — trusted-verifier organisation administration. Same dual gate
      // as application review (QA flag or production admin flag).
      app.get('/v1/admin/qa/verification/trusted-verifiers', routeConfig.profileConfig, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        try { return reply.send(successEnvelope(await trustedVerifiers.listOrgsForAdmin((request.query as {state?: string}).state), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to list trusted verifier organisations') }
      })

      app.post('/v1/admin/qa/verification/trusted-verifiers', {
        ...routeConfig.writeConfig,
        preValidation: rejectUnknownBody(['name', 'slug', 'website', 'ownerHandle', 'scopeTypes']),
        schema: {body: {type: 'object', additionalProperties: false, required: ['name', 'slug', 'ownerHandle', 'scopeTypes'], properties: {
          name: {type: 'string', minLength: 1, maxLength: 120},
          slug: {type: 'string', minLength: 3, maxLength: 80},
          website: {type: 'string', minLength: 1, maxLength: 255},
          ownerHandle: {type: 'string', minLength: 1, maxLength: 80},
          scopeTypes: {type: 'array', minItems: 1, maxItems: 5, items: {type: 'string'}},
        }}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.code(201).send(successEnvelope(await trustedVerifiers.createOrg(auth.actorId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to create trusted verifier organisation') }
      })

      app.post('/v1/admin/qa/verification/trusted-verifiers/:orgId/transitions', {
        ...routeConfig.writeConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['orgId'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}}}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.send(successEnvelope(await trustedVerifiers.transitionOrg(auth.actorId, (request.params as {orgId: string}).orgId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to review trusted verifier organisation') }
      })

      app.post('/v1/admin/qa/verification/trusted-verifiers/:orgId/members', {
        ...routeConfig.writeConfig,
        preValidation: rejectUnknownBody(['handle', 'role']),
        schema: {
          params: {type: 'object', additionalProperties: false, required: ['orgId'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}}},
          body: {type: 'object', additionalProperties: false, required: ['handle'], properties: {
            handle: {type: 'string', minLength: 1, maxLength: 80},
            role: {type: 'string', enum: ['verifier']},
          }},
        },
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.code(201).send(successEnvelope(await trustedVerifiers.addMember(auth.actorId, (request.params as {orgId: string}).orgId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to add trusted verifier member') }
      })

      app.delete('/v1/admin/qa/verification/trusted-verifiers/:orgId/members/:handle', {
        ...routeConfig.writeConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['orgId', 'handle'], properties: {orgId: {type: 'string', minLength: 10, maxLength: 80}, handle: {type: 'string', minLength: 1, maxLength: 80}}}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.send(successEnvelope(await trustedVerifiers.removeMember(auth.actorId, (request.params as {orgId: string}).orgId, (request.params as {handle: string}).handle), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to remove trusted verifier member') }
      })

      // P19 — QA-only paid-tier grant, mirroring the Premium QA fixture.
      // Lets the tier be tested end-to-end without billing.
      app.put('/v1/admin/qa/verification/paid-tier/:handle', {
        ...routeConfig.writeConfig,
        preValidation: rejectUnknownBody(['status', 'effectiveAt', 'expiresAt']),
        schema: {
          params: {type: 'object', additionalProperties: false, required: ['handle'], properties: {handle: {type: 'string', minLength: 1, maxLength: 80}}},
          body: {type: 'object', additionalProperties: false, properties: {
            status: {type: 'string', enum: ['active', 'revoked']},
            effectiveAt: {type: 'string', format: 'date-time'},
            expiresAt: {type: 'string', format: 'date-time'},
          }},
        },
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:ops'); if (!auth) return
        const header = request.headers['idempotency-key']
        if (typeof header !== 'string' || header.trim().length < 8) return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Idempotency-Key of at least 8 characters is required', request.id))
        try { return reply.send(successEnvelope(await paidTier.grantQaFixture(auth.actorId, (request.params as {handle: string}).handle, (request.body ?? {}) as Record<string, unknown>, header.trim()), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to assign QA paid verified tier') }
      })

      // P19 — QA-only impersonation alert review.
      app.get('/v1/admin/qa/verification/impersonation-alerts', routeConfig.profileConfig, async (request, reply) => {
        if (!requireCapability(request, reply, 'admin:moderation')) return
        try { return reply.send(successEnvelope(await impersonation.listAlertsForAdmin((request.query as {state?: string}).state), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to list impersonation alerts') }
      })

      app.post('/v1/admin/qa/verification/impersonation-alerts/:alertId/transitions', {
        ...routeConfig.writeConfig,
        schema: {params: {type: 'object', additionalProperties: false, required: ['alertId'], properties: {alertId: {type: 'string', minLength: 10, maxLength: 80}}}},
      }, async (request, reply) => {
        const auth = requireCapability(request, reply, 'admin:moderation'); if (!auth) return
        try { return reply.send(successEnvelope(await impersonation.transitionAlert(auth.actorId, (request.params as {alertId: string}).alertId, (request.body ?? {}) as Record<string, unknown>), request.id)) }
        catch (error) { return fail(reply, error, request.id, 'Unable to review impersonation alert') }
      })
    }
  }
}
