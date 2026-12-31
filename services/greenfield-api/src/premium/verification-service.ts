import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {evaluateBadgesForActor} from '../domains/identity-transfer/badges.js'
import {invalidatePublicIdentity, VERIFICATION_TYPES, type VerificationType} from './badges.js'
import type {ImpersonationService} from './impersonation.js'
import type {PaidVerifiedTierService} from './paid-verified-tier.js'
import type {TrustedVerifierService} from './trusted-verifiers.js'
import {VERIFIED_BILLING_DEPENDENCY} from './verified-billing.js'

type VerificationState = 'unverified' | 'pending' | 'under_review' | 'verified' | 'paused' | 'denied' | 'revoked'
type ApplicationState = Exclude<VerificationState, 'unverified'>
type AppealState = 'pending' | 'under_review' | 'accepted' | 'denied'

const TRANSITIONS: Record<ApplicationState, Partial<Record<string, ApplicationState>>> = {
  pending: {start_review: 'under_review', deny: 'denied'},
  under_review: {approve: 'verified', deny: 'denied', pause: 'paused'},
  verified: {pause: 'paused', revoke: 'revoked'},
  paused: {resume: 'verified', reopen: 'under_review', revoke: 'revoked'},
  denied: {},
  revoked: {},
}

export class VerificationService {
  constructor(
    private readonly db: ModulaDb,
    private readonly dependencies: {
      paidTier?: PaidVerifiedTierService
      impersonation?: ImpersonationService
      trustedVerifiers?: TrustedVerifierService
      /**
       * Whether review decisions made through this instance are synthetic
       * (QA fixtures). Routes pass `!verificationAdminEnabled`: decisions
       * taken under the production admin gate are real and must not be
       * stamped synthetic. Defaults to true (the historical QA behaviour).
       */
      syntheticDecisions?: boolean
    } = {},
  ) {}

  private get syntheticDecisions() {
    return this.dependencies.syntheticDecisions ?? true
  }

  async me(accountId: string) {
    const status = await this.db.selectFrom('greenfield_verification_statuses').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    const applications = await this.db.selectFrom('greenfield_verification_applications')
      .select(['application_id', 'requested_type', 'state', 'statement', 'review_reason', 'reverification_due_at', 'revision', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId).orderBy('created_at', 'desc').execute()
    const appeals = await this.db.selectFrom('greenfield_verification_appeals')
      .select(['appeal_id', 'application_id', 'state', 'statement', 'review_reason', 'revision', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId).orderBy('created_at', 'desc').execute()
    const trustedVerifier = (await this.dependencies.trustedVerifiers?.orgOwnedBy(accountId)) ?? null
    const paidTier = this.dependencies.paidTier
      ? await this.dependencies.paidTier.meBlock(accountId)
      : {
          active: false,
          status: null,
          entitlementSource: null,
          effectiveAt: null,
          expiresAt: null,
          impersonationMonitoring: false,
          billing: {available: false, provider: null, dependency: VERIFIED_BILLING_DEPENDENCY},
        }
    const openAlerts = (await this.dependencies.impersonation?.openAlertCount(accountId)) ?? 0
    return {
      schemaVersion: 1,
      status: status?.state ?? 'unverified',
      type: status?.verification_type ?? null,
      effectiveAt: status?.effective_at.toISOString() ?? null,
      reverificationDueAt: status?.reverification_due_at?.toISOString() ?? null,
      revision: status?.revision ?? 0,
      documentCollection: {enabled: false},
      // P19 provenance: which route verified this account, and by whom.
      verifiedVia: (status?.verified_via ?? null) as 'application' | 'trusted_verifier' | null,
      verifiedByOrgId: status?.verified_by_org_id ?? null,
      // P19: the trusted-verifier organisation this account owns, if any.
      trustedVerifier,
      // P19: paid verified tier. A subscription badge, never identity verification.
      paidTier,
      impersonationAlerts: {open: openAlerts},
      applications: applications.map(presentApplication),
      appeals: appeals.map(row => ({...row, created_at: undefined, updated_at: undefined, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()})),
    }
  }

  async createApplication(accountId: string, actorId: string, input: Record<string, unknown>) {
    const requestedType = String(input.type ?? '') as VerificationType
    if (!VERIFICATION_TYPES.includes(requestedType)) invalid(`type must be ${VERIFICATION_TYPES.join(', ')}`)
    const statement = optionalText(input.statement, 1000)
    const open = await this.db.selectFrom('greenfield_verification_applications').select('application_id').where('account_id', '=', accountId).where('state', 'in', ['pending', 'under_review', 'verified', 'paused']).executeTakeFirst()
    if (open) conflict('An active verification application already exists')
    // P19: one active verification per account, whichever route granted it.
    // A trusted-verifier grant counts as verified; re-applying would fork
    // provenance between the grant and the application.
    const current = await this.db.selectFrom('greenfield_verification_statuses').select('state').where('account_id', '=', accountId).executeTakeFirst()
    if (current?.state === 'verified') conflict('Account is already verified')
    const now = new Date()
    const applicationId = uuidv7()
    const previous = await this.db.selectFrom('greenfield_verification_statuses').select('state').where('account_id', '=', accountId).executeTakeFirst()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_verification_applications').values({
        application_id: applicationId, account_id: accountId, requested_type: requestedType, state: 'pending', statement,
        submitted_by_actor_id: actorId, reviewer_actor_id: null, review_reason: null, reverification_due_at: null,
        revision: 1, created_at: now, updated_at: now,
      }).execute()
      await trx.insertInto('greenfield_verification_statuses').values({
        account_id: accountId, state: 'pending', verification_type: null, active_application_id: applicationId,
        effective_at: now, reverification_due_at: null, revision: (previous ? 2 : 1), updated_at: now,
      }).onConflict(oc => oc.column('account_id').doUpdateSet({state: 'pending', verification_type: null, active_application_id: applicationId, effective_at: now, reverification_due_at: null, revision: eb => eb('greenfield_verification_statuses.revision', '+', 1), updated_at: now})).execute()
      await this.insertEvent(trx as unknown as ModulaDb, {accountId, applicationId, appealId: null, eventType: 'application_created', from: previous?.state ?? 'unverified', to: 'pending', actorId, reason: null})
    })
    await this.invalidateAccount(accountId)
    return this.me(accountId)
  }

  async createAppeal(accountId: string, actorId: string, applicationId: string, input: Record<string, unknown>) {
    const application = await this.db.selectFrom('greenfield_verification_applications').selectAll().where('application_id', '=', applicationId).where('account_id', '=', accountId).executeTakeFirst()
    if (!application) notFound('Verification application not found')
    if (!['denied', 'revoked'].includes(application.state)) conflict('Only denied or revoked decisions may be appealed')
    const statement = requiredText(input.statement, 1000)
    const appealId = uuidv7()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_verification_appeals').values({
        appeal_id: appealId, application_id: applicationId, account_id: accountId, state: 'pending', statement,
        submitted_by_actor_id: actorId, reviewer_actor_id: null, review_reason: null, revision: 1, created_at: now, updated_at: now,
      }).execute()
      await this.insertEvent(trx as unknown as ModulaDb, {accountId, applicationId, appealId, eventType: 'appeal_created', from: application.state, to: application.state, actorId, reason: null})
    })
    return this.me(accountId)
  }

  async listApplications(state?: string) {
    let query = this.db.selectFrom('greenfield_verification_applications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_applications.account_id')
      .select(['greenfield_verification_applications.application_id', 'greenfield_verification_applications.requested_type', 'greenfield_verification_applications.state', 'greenfield_verification_applications.statement', 'greenfield_verification_applications.review_reason', 'greenfield_verification_applications.reverification_due_at', 'greenfield_verification_applications.revision', 'greenfield_verification_applications.created_at', 'greenfield_verification_applications.updated_at', 'greenfield_accounts.primary_handle'])
      .orderBy('greenfield_verification_applications.created_at', 'asc')
    if (state) query = query.where('greenfield_verification_applications.state', '=', state as ApplicationState)
    const rows = await query.execute()
    return rows.map(row => ({applicationId: row.application_id, handle: row.primary_handle, type: row.requested_type, state: row.state, statement: row.statement, reviewReason: row.review_reason, reverificationDueAt: row.reverification_due_at?.toISOString() ?? null, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}))
  }

  async getApplicationForAdmin(applicationId: string) {
    const application = await this.db.selectFrom('greenfield_verification_applications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_applications.account_id')
      .select(['greenfield_verification_applications.application_id', 'greenfield_verification_applications.account_id', 'greenfield_verification_applications.requested_type', 'greenfield_verification_applications.state', 'greenfield_verification_applications.statement', 'greenfield_verification_applications.review_reason', 'greenfield_verification_applications.reverification_due_at', 'greenfield_verification_applications.revision', 'greenfield_verification_applications.created_at', 'greenfield_verification_applications.updated_at', 'greenfield_accounts.primary_handle'])
      .where('greenfield_verification_applications.application_id', '=', applicationId)
      .executeTakeFirst()
    if (!application) notFound('Verification application not found')
    const status = await this.db.selectFrom('greenfield_verification_statuses').selectAll().where('account_id', '=', application.account_id).executeTakeFirst()
    const appeals = await this.db.selectFrom('greenfield_verification_appeals').selectAll().where('application_id', '=', applicationId).orderBy('created_at', 'asc').execute()
    const events = await this.listEvents({applicationId, limit: 200})
    return {
      schemaVersion: 1,
      application: {
        applicationId: application.application_id, accountId: application.account_id, handle: application.primary_handle,
        type: application.requested_type, state: application.state, statement: application.statement,
        reviewReason: application.review_reason, reverificationDueAt: application.reverification_due_at?.toISOString() ?? null,
        revision: application.revision, createdAt: application.created_at.toISOString(), updatedAt: application.updated_at.toISOString(),
      },
      status: status ? {
        state: status.state, type: status.verification_type, effectiveAt: status.effective_at.toISOString(),
        reverificationDueAt: status.reverification_due_at?.toISOString() ?? null, revision: status.revision,
        verifiedVia: status.verified_via ?? null, verifiedByOrgId: status.verified_by_org_id ?? null,
      } : null,
      appeals: appeals.map(row => ({appealId: row.appeal_id, applicationId: row.application_id, state: row.state, statement: row.statement, reviewReason: row.review_reason, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()})),
      events,
    }
  }

  async listAppeals(state?: string) {
    let query = this.db.selectFrom('greenfield_verification_appeals')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_appeals.account_id')
      .select(['greenfield_verification_appeals.appeal_id', 'greenfield_verification_appeals.application_id', 'greenfield_verification_appeals.state', 'greenfield_verification_appeals.statement', 'greenfield_verification_appeals.review_reason', 'greenfield_verification_appeals.revision', 'greenfield_verification_appeals.created_at', 'greenfield_verification_appeals.updated_at', 'greenfield_accounts.primary_handle'])
      .orderBy('greenfield_verification_appeals.created_at', 'asc')
    if (state) query = query.where('greenfield_verification_appeals.state', '=', state as AppealState)
    const rows = await query.execute()
    return rows.map(row => ({appealId: row.appeal_id, applicationId: row.application_id, handle: row.primary_handle, state: row.state, statement: row.statement, reviewReason: row.review_reason, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}))
  }

  async listEvents(input: {applicationId?: string; accountId?: string; limit?: number} = {}) {
    const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 50) || 50))
    let query = this.db.selectFrom('greenfield_verification_events').selectAll()
    if (input.applicationId) query = query.where('application_id', '=', input.applicationId)
    if (input.accountId) query = query.where('account_id', '=', input.accountId)
    const rows = await query.orderBy('occurred_at', 'desc').limit(limit).execute()
    return rows.map(row => ({
      eventId: row.event_id, accountId: row.account_id, applicationId: row.application_id, appealId: row.appeal_id,
      eventType: row.event_type, fromState: row.from_state, toState: row.to_state, actorId: row.actor_id, reason: row.reason,
      syntheticQaDecision: (row.audit_metadata as {syntheticQaDecision?: unknown} | null)?.syntheticQaDecision ?? null,
      occurredAt: row.occurred_at.toISOString(),
    }))
  }

  async transition(reviewerActorId: string, applicationId: string, input: Record<string, unknown>) {
    const application = await this.db.selectFrom('greenfield_verification_applications').selectAll().where('application_id', '=', applicationId).executeTakeFirst()
    if (!application) notFound('Verification application not found')
    const action = String(input.action ?? '')
    const next = TRANSITIONS[application.state][action]
    if (!next) conflict(`Transition ${action || '(missing)'} is not allowed from ${application.state}`)
    const reason = optionalText(input.reason, 1000)
    if (['deny', 'pause', 'revoke'].includes(action) && !reason) invalid('reason is required for this transition')
    const reverificationDueAt = input.reverificationDueAt == null ? application.reverification_due_at : parseDate(input.reverificationDueAt)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_verification_applications').set({
        state: next, reviewer_actor_id: reviewerActorId, review_reason: reason,
        reverification_due_at: reverificationDueAt, revision: application.revision + 1, updated_at: now,
      }).where('application_id', '=', applicationId).where('revision', '=', application.revision).executeTakeFirstOrThrow()
      const existing = await trx.selectFrom('greenfield_verification_statuses').select('revision').where('account_id', '=', application.account_id).executeTakeFirst()
      await trx.insertInto('greenfield_verification_statuses').values({
        account_id: application.account_id, state: next, verification_type: next === 'verified' ? application.requested_type : null,
        active_application_id: applicationId, effective_at: now, reverification_due_at: reverificationDueAt,
        revision: (existing?.revision ?? 0) + 1, updated_at: now,
        verified_via: next === 'verified' ? 'application' : null,
        verified_by_org_id: null,
      }).onConflict(oc => oc.column('account_id').doUpdateSet({
        state: next, verification_type: next === 'verified' ? application.requested_type : null,
        active_application_id: applicationId, effective_at: now, reverification_due_at: reverificationDueAt,
        revision: (existing?.revision ?? 0) + 1, updated_at: now,
        verified_via: next === 'verified' ? 'application' : null,
        verified_by_org_id: null,
      })).execute()
      await this.insertEvent(trx as unknown as ModulaDb, {accountId: application.account_id, applicationId, appealId: null, eventType: `review_${action}`, from: application.state, to: next, actorId: reviewerActorId, reason})
    })
    await this.invalidateAccount(application.account_id)
    return this.me(application.account_id)
  }

  // ---------------------------------------------------------------------------
  // Production verification review (verify.modula.digital).
  //
  // Deliberately separate from the QA review methods above: these run without
  // MODULA_VERIFICATION_QA_REVIEW_ENABLED, are reached only with the dedicated
  // verification:review capability, return narrow reviewer projections (never
  // me(), never an email, no documents exist to return), check the caller's
  // expectedRevision under a row lock, and write a truthful audit record.
  // Appeals are explicitly out of v1: an appealed application stays visible
  // here with its appeal events in history, but accepting or denying an
  // appeal has no production route yet.
  // ---------------------------------------------------------------------------

  async reviewListApplications(reviewerAccountId: string, input: {state?: unknown; limit?: unknown; cursor?: unknown}) {
    const state = parseReviewState(input.state)
    const limit = parseReviewLimit(input.limit)
    const cursor = parseReviewCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_verification_applications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_applications.account_id')
      .select([
        'greenfield_verification_applications.application_id',
        'greenfield_verification_applications.account_id',
        'greenfield_verification_applications.requested_type',
        'greenfield_verification_applications.state',
        'greenfield_verification_applications.revision',
        'greenfield_verification_applications.created_at',
        'greenfield_verification_applications.updated_at',
        'greenfield_accounts.primary_handle',
      ])
      // Oldest first: this is a queue. application_id breaks created_at ties
      // so the keyset cursor below is exact.
      .orderBy('greenfield_verification_applications.created_at', 'asc')
      .orderBy('greenfield_verification_applications.application_id', 'asc')
      .limit(limit + 1)
    if (state) query = query.where('greenfield_verification_applications.state', '=', state)
    if (cursor) {
      query = query.where(eb => eb.or([
        eb('greenfield_verification_applications.created_at', '>', cursor.createdAt),
        eb.and([
          eb('greenfield_verification_applications.created_at', '=', cursor.createdAt),
          eb('greenfield_verification_applications.application_id', '>', cursor.applicationId),
        ]),
      ]))
    }
    const rows = await query.execute()
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      applications: page.map(row => ({
        applicationId: row.application_id,
        handle: row.primary_handle,
        type: row.requested_type,
        state: row.state,
        revision: row.revision,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        selfApplication: row.account_id === reviewerAccountId,
      })),
      nextCursor: rows.length > limit && last
        ? Buffer.from(JSON.stringify({createdAt: last.created_at.toISOString(), applicationId: last.application_id}), 'utf8').toString('base64url')
        : null,
    }
  }

  async reviewApplicationDetail(reviewerAccountId: string, applicationId: string) {
    const row = await this.reviewApplicationRow(this.db, applicationId)
    if (!row) notFound('Verification application not found')
    const events = await this.db.selectFrom('greenfield_verification_events')
      .select(['event_id', 'event_type', 'from_state', 'to_state', 'reason', 'occurred_at'])
      .where('application_id', '=', applicationId)
      .orderBy('occurred_at', 'asc')
      .orderBy('event_id', 'asc')
      .execute()
    return {
      application: presentReviewApplication(row, reviewerAccountId),
      history: events.map(event => ({
        eventId: event.event_id,
        type: event.event_type,
        fromState: event.from_state,
        toState: event.to_state,
        reason: event.reason,
        createdAt: event.occurred_at.toISOString(),
      })),
    }
  }

  async reviewTransition(
    reviewer: {accountId: string; actorId: string},
    applicationId: string,
    input: Record<string, unknown>,
    requestId: string,
  ) {
    const action = typeof input.action === 'string' ? input.action : ''
    if (!REVIEW_ACTIONS.includes(action)) invalid(`action must be ${REVIEW_ACTIONS.join(', ')}`)
    const expectedRevision = input.expectedRevision
    if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
      invalid('expectedRevision must be a positive integer')
    }
    if (input.reason != null && typeof input.reason !== 'string') invalid('reason must be a string')
    const reason = optionalText(input.reason, 1000)
    if (['deny', 'pause', 'revoke'].includes(action) && !reason) invalid('reason is required for this transition')
    // Omitted or null keeps the stored date; a supplied date must be a real
    // timestamp in the future.
    let reverificationDueAt: Date | undefined
    if (input.reverificationDueAt != null) {
      if (typeof input.reverificationDueAt !== 'string') invalid('reverificationDueAt must be an ISO timestamp')
      reverificationDueAt = parseDate(input.reverificationDueAt)
      if (reverificationDueAt.getTime() <= Date.now()) invalid('reverificationDueAt must be in the future')
    }
    const now = new Date()
    const updated = await this.db.transaction().execute(async trx => {
      // Row lock first, then every check against the locked row: two
      // reviewers (or two tabs) cannot both apply a decision read from the
      // same revision.
      const application = await trx.selectFrom('greenfield_verification_applications')
        .selectAll()
        .where('application_id', '=', applicationId)
        .forUpdate()
        .executeTakeFirst()
      if (!application) notFound('Verification application not found')
      if (application.revision !== expectedRevision) {
        conflict(`Verification application changed since it was read (revision ${application.revision}, expected ${expectedRevision})`)
      }
      const next = TRANSITIONS[application.state][action]
      if (!next) conflict(`Transition ${action} is not allowed from ${application.state}`)
      const dueAt = reverificationDueAt ?? application.reverification_due_at
      await trx.updateTable('greenfield_verification_applications').set({
        state: next, reviewer_actor_id: reviewer.actorId, review_reason: reason,
        reverification_due_at: dueAt, revision: application.revision + 1, updated_at: now,
      }).where('application_id', '=', applicationId).where('revision', '=', application.revision).executeTakeFirstOrThrow()
      const existing = await trx.selectFrom('greenfield_verification_statuses').select('revision').where('account_id', '=', application.account_id).forUpdate().executeTakeFirst()
      await trx.insertInto('greenfield_verification_statuses').values({
        account_id: application.account_id, state: next, verification_type: next === 'verified' ? application.requested_type : null,
        active_application_id: applicationId, effective_at: now, reverification_due_at: dueAt,
        revision: (existing?.revision ?? 0) + 1, updated_at: now,
        verified_via: next === 'verified' ? 'application' : null,
        verified_by_org_id: null,
      }).onConflict(oc => oc.column('account_id').doUpdateSet({
        state: next, verification_type: next === 'verified' ? application.requested_type : null,
        active_application_id: applicationId, effective_at: now, reverification_due_at: dueAt,
        revision: (existing?.revision ?? 0) + 1, updated_at: now,
        verified_via: next === 'verified' ? 'application' : null,
        verified_by_org_id: null,
      })).execute()
      await this.insertEvent(trx as unknown as ModulaDb, {
        accountId: application.account_id, applicationId, appealId: null,
        eventType: `review_${action}`, from: application.state, to: next,
        actorId: reviewer.actorId, reason,
        // Truthful audit: a real console decision, never a synthetic QA one.
        // Self-review is allowed in v1 (the founder reviews his own pending
        // application) and is recorded here in the open, not hidden.
        auditMetadata: {source: 'verify_console', requestId, selfReview: application.account_id === reviewer.accountId},
      })
      const row = await this.reviewApplicationRow(trx as unknown as ModulaDb, applicationId)
      if (!row) notFound('Verification application not found')
      return row
    })
    await this.invalidateAccount(updated.account_id)
    return {application: presentReviewApplication(updated, reviewer.accountId)}
  }

  private async reviewApplicationRow(db: ModulaDb, applicationId: string) {
    return db.selectFrom('greenfield_verification_applications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_applications.account_id')
      .select([
        'greenfield_verification_applications.application_id',
        'greenfield_verification_applications.account_id',
        'greenfield_verification_applications.requested_type',
        'greenfield_verification_applications.state',
        'greenfield_verification_applications.statement',
        'greenfield_verification_applications.review_reason',
        'greenfield_verification_applications.reverification_due_at',
        'greenfield_verification_applications.revision',
        'greenfield_verification_applications.created_at',
        'greenfield_verification_applications.updated_at',
        'greenfield_accounts.primary_handle',
      ])
      .where('greenfield_verification_applications.application_id', '=', applicationId)
      .executeTakeFirst()
  }

  async transitionAppeal(reviewerActorId: string, appealId: string, input: Record<string, unknown>) {
    const appeal = await this.db.selectFrom('greenfield_verification_appeals').selectAll().where('appeal_id', '=', appealId).executeTakeFirst()
    if (!appeal) notFound('Verification appeal not found')
    const action = String(input.action ?? '')
    const next = action === 'start_review' && appeal.state === 'pending' ? 'under_review'
      : action === 'accept' && ['pending', 'under_review'].includes(appeal.state) ? 'accepted'
      : action === 'deny' && ['pending', 'under_review'].includes(appeal.state) ? 'denied'
      : null
    if (!next) conflict(`Appeal transition ${action || '(missing)'} is not allowed from ${appeal.state}`)
    const reason = optionalText(input.reason, 1000)
    if (['accept', 'deny'].includes(action) && !reason) invalid('reason is required for this transition')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_verification_appeals').set({state: next, reviewer_actor_id: reviewerActorId, review_reason: reason, revision: appeal.revision + 1, updated_at: now}).where('appeal_id', '=', appealId).where('revision', '=', appeal.revision).executeTakeFirstOrThrow()
      if (next === 'accepted') {
        const application = await trx.selectFrom('greenfield_verification_applications').selectAll().where('application_id', '=', appeal.application_id).executeTakeFirstOrThrow()
        await trx.updateTable('greenfield_verification_applications').set({state: 'under_review', reviewer_actor_id: reviewerActorId, review_reason: reason, revision: application.revision + 1, updated_at: now}).where('application_id', '=', appeal.application_id).execute()
        const status = await trx.selectFrom('greenfield_verification_statuses').select('revision').where('account_id', '=', appeal.account_id).executeTakeFirstOrThrow()
        await trx.updateTable('greenfield_verification_statuses').set({state: 'under_review', verification_type: null, active_application_id: appeal.application_id, effective_at: now, revision: status.revision + 1, updated_at: now}).where('account_id', '=', appeal.account_id).execute()
      }
      await this.insertEvent(trx as unknown as ModulaDb, {accountId: appeal.account_id, applicationId: appeal.application_id, appealId, eventType: `appeal_${action}`, from: appeal.state, to: next, actorId: reviewerActorId, reason})
    })
    await this.invalidateAccount(appeal.account_id)
    return this.me(appeal.account_id)
  }

  private async insertEvent(db: ModulaDb, input: {accountId: string; applicationId: string | null; appealId: string | null; eventType: string; from: string | null; to: string; actorId: string; reason: string | null; auditMetadata?: Record<string, unknown>}) {
    await db.insertInto('greenfield_verification_events').values({
      event_id: uuidv7(), account_id: input.accountId, application_id: input.applicationId, appeal_id: input.appealId,
      event_type: input.eventType, from_state: input.from, to_state: input.to, actor_id: input.actorId,
      reason: input.reason, audit_metadata: input.auditMetadata ?? {syntheticQaDecision: this.syntheticDecisions && isDecisionEvent(input.eventType)}, occurred_at: new Date(),
    }).execute()
  }

  private async invalidateAccount(accountId: string) {
    const actors = await this.db.selectFrom('actors').select('id').where('account_id', '=', accountId).execute()
    invalidatePublicIdentity(actors.map(row => row.id))
    try { await evaluateBadgesForActor(this.db, `actor-${accountId}`) } catch { /* badge evaluation never blocks a verification change */ }
  }
}

const REVIEW_STATES: ApplicationState[] = ['pending', 'under_review', 'verified', 'paused', 'denied', 'revoked']
const REVIEW_ACTIONS = ['start_review', 'approve', 'deny', 'pause', 'resume', 'reopen', 'revoke']
const REVIEW_PAGE_DEFAULT = 25
const REVIEW_PAGE_MAX = 100

function presentReviewApplication(
  row: {
    application_id: string; account_id: string; requested_type: string; state: string
    statement: string | null; review_reason: string | null; reverification_due_at: Date | null
    revision: number; created_at: Date; updated_at: Date; primary_handle: string
  },
  reviewerAccountId: string,
) {
  return {
    applicationId: row.application_id,
    handle: row.primary_handle,
    type: row.requested_type,
    state: row.state,
    statement: row.statement,
    reviewReason: row.review_reason,
    reverificationDueAt: row.reverification_due_at?.toISOString() ?? null,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    selfApplication: row.account_id === reviewerAccountId,
    // Honest and permanent until document collection really exists: the
    // console must not imply evidence was checked.
    documentCollection: {enabled: false as const},
  }
}

function parseReviewState(value: unknown): ApplicationState | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !REVIEW_STATES.includes(value as ApplicationState)) {
    invalid(`state must be ${REVIEW_STATES.join(', ')}`)
  }
  return value as ApplicationState
}

function parseReviewLimit(value: unknown): number {
  if (value === undefined) return REVIEW_PAGE_DEFAULT
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) invalid('limit must be a positive integer')
  const limit = Number(value)
  if (limit < 1 || limit > REVIEW_PAGE_MAX) invalid(`limit must be between 1 and ${REVIEW_PAGE_MAX}`)
  return limit
}

function parseReviewCursor(value: unknown): {createdAt: Date; applicationId: string} | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !value || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) invalid('cursor is invalid')
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) } catch { invalid('cursor is invalid') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('cursor is invalid')
  const record = parsed as Record<string, unknown>
  if (Object.keys(record).sort().join(',') !== 'applicationId,createdAt') invalid('cursor is invalid')
  if (typeof record.createdAt !== 'string' || typeof record.applicationId !== 'string' || !record.applicationId || record.applicationId.length > 80) {
    invalid('cursor is invalid')
  }
  const createdAt = new Date(record.createdAt)
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== record.createdAt) invalid('cursor is invalid')
  return {createdAt, applicationId: record.applicationId}
}

/**
 * Review decisions are the events a reviewer causes: application transitions
 * (review_*) and appeal review actions. User actions (application_created,
 * appeal_created) are never decisions, synthetic or otherwise.
 */
function isDecisionEvent(eventType: string) {
  return eventType.startsWith('review_') || eventType === 'appeal_start_review' || eventType === 'appeal_accept' || eventType === 'appeal_deny'
}

function presentApplication(row: {application_id: string; requested_type: string; state: string; statement: string | null; review_reason: string | null; reverification_due_at: Date | null; revision: number; created_at: Date; updated_at: Date}) {
  return {applicationId: row.application_id, requestedType: row.requested_type, state: row.state, statement: row.statement, reviewReason: row.review_reason, reverificationDueAt: row.reverification_due_at?.toISOString() ?? null, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}

function optionalText(value: unknown, max: number) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  if (text.length > max) invalid(`Text exceeds ${max} characters`)
  return text
}
function requiredText(value: unknown, max: number) { const text = optionalText(value, max); if (!text) invalid('statement is required'); return text }
function parseDate(value: unknown) { const date = new Date(String(value)); if (Number.isNaN(date.getTime())) invalid('Invalid timestamp'); return date }
function invalid(message: string): never { throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'}) }
function conflict(message: string): never { throw Object.assign(new Error(message), {code: 'CONFLICT'}) }
function notFound(message: string): never { throw Object.assign(new Error(message), {code: 'NOT_FOUND'}) }
