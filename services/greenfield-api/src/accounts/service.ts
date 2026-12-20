import {createHash, randomBytes} from 'node:crypto'
import {mintPrincipalId} from '@modula/greenfield-identity'
import {GREENFIELD_INITIAL_COLLECTIONS} from '@modula/greenfield-protocol'
import type {Transaction} from 'kysely'
import type {AppConfig} from '../config/index.js'
import {inbandAuthTokensEnabled} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import type {Database} from '../database/types.js'
import {hashPassword, verifyPassword} from '../lib/password.js'
import {uuidv7} from '../lib/uuidv7.js'
import {displayNameFromIdentityMetadata, MailService} from '../mail/service.js'
import {MailIdentityService} from '../mail/identity-service.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {MolibooGenesisService} from '../domains/moliboo-genesis/service.js'
import {CredentialRegistryService} from '../auth/credentials/service.js'
import {SecurityEventService} from '../auth/security-events/service.js'
import {ChallengeService} from '../auth/challenges/service.js'
import {authError} from '../auth/errors.js'
import {
  assertHandleAvailable,
  canonicalHandle,
  claimPrimaryHandleRow,
  handleChangeNextAllowedAt,
  handleConflict,
  isUniqueViolation,
  lockHandleForClaim,
  releaseHoldUntil,
  resolveHandle,
  validateHandle,
} from './handle.js'
import {TEEN_SAFETY_DEFAULTS} from '../config/env.js'
import {ageGroupForDateOfBirth, defaultTeenSettingsValues, isUsableDateOfBirth, parseDateOfBirth} from '../domains/teen-safety/policy.js'
import {
  issueDecoyEmailVerification,
  issuePendingEmailVerification,
  type EmailVerificationChallengeIssue,
} from './verification-challenge.js'

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export type PublicAccount = {
  accountId: string
  primaryHandle: string
  status: string
  createdAt: string
  updatedAt: string
  email?: string
}

export class AccountService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
    private readonly mail?: MailService,
    private readonly credentials = new CredentialRegistryService(db),
    private readonly securityEvents = new SecurityEventService(db),
    private readonly challenges = new ChallengeService(db, config),
    private readonly mailIdentities = new MailIdentityService(db),
  ) {}

  async register(input: {
    email: string
    password: string
    handle: string
    displayName?: string
    inviteCode?: string
    acceptedTerms?: boolean
    /** Optional date of birth (YYYY-MM-DD). When it makes the account a teen, the profile is private by default. Set-once; see TeenSafetyService. */
    dateOfBirth?: string
    correlationId?: string
    ipHash?: string | null
  }) {
    const email = input.email.trim().toLowerCase()
    const displayName = (input.displayName ?? '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw Object.assign(new Error('Valid email required'), {code: 'VALIDATION_FAILED'})
    }
    // P17: an optional date of birth at registration. Validated the same
    // way as the dedicated endpoint; stored on the account, never in a DTO.
    let dateOfBirth: Date | null = null
    if (input.dateOfBirth !== undefined && input.dateOfBirth !== null && input.dateOfBirth !== '') {
      dateOfBirth = parseDateOfBirth(input.dateOfBirth)
      if (!dateOfBirth || !isUsableDateOfBirth(dateOfBirth, new Date())) {
        throw Object.assign(new Error('dateOfBirth must be a valid past date (YYYY-MM-DD) for an age of at most 120'), {code: 'VALIDATION_FAILED'})
      }
    }
    if (displayName.length < 2 || displayName.length > 80) {
      throw Object.assign(new Error('Display name must be between 2 and 80 characters'), {code: 'VALIDATION_FAILED'})
    }
    if (input.password.length < 10) {
      throw Object.assign(new Error('Password must be at least 10 characters'), {code: 'VALIDATION_FAILED'})
    }
    if (input.acceptedTerms !== true) {
      throw Object.assign(new Error('Terms and privacy acknowledgement required'), {code: 'VALIDATION_FAILED'})
    }
    if (this.config.registrationMode === 'closed') {
      throw Object.assign(new Error('Registration is closed'), {code: 'FORBIDDEN'})
    }
    if (
      this.config.registrationMode === 'invite-only' &&
      !this.config.registrationInviteCodes.includes(input.inviteCode ?? '')
    ) {
      throw Object.assign(new Error('Valid invitation required'), {code: 'FORBIDDEN'})
    }

    const handle = await assertHandleAvailable(this.db, input.handle)
    const existing = await this.db
      .selectFrom('greenfield_auth_identities')
      .select('identity_id')
      .where('kind', '=', 'email')
      .where('identifier', '=', email)
      .executeTakeFirst()
    if (existing) throw Object.assign(new Error('Email is already registered'), {code: 'CONFLICT'})

    const accountId = uuidv7()
    const now = new Date()
    const verificationExpiresAt = new Date(now.getTime() + this.config.emailVerificationTtlHours * 3_600_000)
    // #194: the legacy in-band verification token is minted only behind the explicit test-only
    // flag MODULA_TEST_INBAND_AUTH_TOKENS=1 (never derived from "not production").
    const legacyVerificationToken = inbandAuthTokensEnabled(this.config) ? randomBytes(32).toString('base64url') : null
    const passwordHash = await hashPassword(input.password)
    let verificationChallengeId = ''
    let verificationChallengeExpiresAt = verificationExpiresAt

    await this.db.transaction().execute(async trx => {
      // One namespace, one lock (Handles v1 design 2.2): re-resolve
      // inside the per-handle advisory lock so signup can never race a
      // page, a bot or a handle change to the same name.
      await lockHandleForClaim(trx, handle)
      await assertHandleAvailable(trx, handle)
      await trx
        .insertInto('greenfield_accounts')
        .values({
          account_id: accountId,
          // M1: the portable principal, minted fresh alongside (never
          // derived from) the node-local account id. Internal only: no
          // DTO carries it until a node identity can resolve it.
          principal_id: mintPrincipalId(),
          primary_handle: handle,
          status: 'pendingVerification',
          date_of_birth: dateOfBirth,
          created_at: now,
          updated_at: now,
        })
        .execute()
      // A released row whose hold has expired is claimed by update,
      // not insert — the primary key used to make it unclaimable forever.
      await claimPrimaryHandleRow(trx, handle, accountId, now)
      await trx
        .insertInto('greenfield_handle_history')
        .values({history_id: uuidv7(), account_id: accountId, handle, action: 'claimed', created_at: now})
        .execute()
      await trx
        .insertInto('greenfield_auth_identities')
        .values({
          identity_id: uuidv7(),
          account_id: accountId,
          kind: 'email',
          identifier: email,
          verified_at: null,
          metadata: {
            displayName,
            agreements: {
              terms: true,
              privacy: true,
              acceptedAt: now.toISOString(),
            },
          },
          created_at: now,
          updated_at: now,
        })
        .execute()
      await this.mailIdentities.ensurePendingIdentityInTransaction(trx, accountId, now)
      await trx
        .insertInto('greenfield_password_credentials')
        .values({
          account_id: accountId,
          password_hash: passwordHash,
          params: {algorithm: 'argon2id'},
          updated_at: now,
        })
        .execute()
      const credentialRegistry = this.credentials.forDb(trx)
      await credentialRegistry.createPasswordMethod({
        accountId,
        verifiedAt: now,
        metadata: {algorithm: 'argon2id'},
      })
      await credentialRegistry.createEmailOtpMethod({
        accountId,
        email,
        state: 'pending',
        verifiedAt: null,
        createdAt: now,
      })
      if (legacyVerificationToken) {
        await trx
          .insertInto('greenfield_email_verifications')
          .values({
            verification_id: uuidv7(),
            account_id: accountId,
            token_hash: tokenHash(legacyVerificationToken),
            expires_at: verificationExpiresAt,
            consumed_at: null,
            created_at: now,
          })
          .execute()
      }
      const verificationChallenge = await this.challenges.forDb(trx).create({
        purpose: 'email_verification',
        accountId,
        methodId: `email-otp-${accountId}`,
        subjectIdentifier: email,
        deliveryChannel: 'email',
        ttlSeconds: Math.max(10 * 60, this.config.emailVerificationTtlHours * 3_600),
        attemptLimit: 5,
        rateLimitKeys: [
          `account:${accountId}`,
          `email:${email}`,
          ...(input.ipHash ? [`ip:${input.ipHash}`] : []),
        ],
        supersedeExisting: true,
        metadata: {
          issuedFor: 'registration_verification',
          recipient: maskEmail(email),
        },
      })
      verificationChallengeId = verificationChallenge.challengeId
      verificationChallengeExpiresAt = verificationChallenge.expiresAt
      await this.mail?.queueVerification(trx, {
        accountId,
        email,
        displayName,
        handle,
        code: verificationChallenge.code,
        expiresAt: verificationChallenge.expiresAt,
        correlationId: input.correlationId,
      })
      await new AuditRepository(trx).append(
        'account.registered',
        {handle, agreements: {terms: true, privacy: true}},
        {type: 'greenfield_account', id: accountId, actorId: null},
        {accountId},
      )
      await this.securityEvents.forDb(trx).record({
        accountId,
        eventType: 'account.registered',
        methodType: 'password',
        methodId: `password-${accountId}`,
        severity: 'notice',
        metadata: {handle, emailVerificationRequired: true},
      })
    })

    // MOLIBOO-GENESIS-01: a Personal Moliboo is born at registration.
    // This runs AFTER the registration transaction commits and must NEVER
    // fail registration: a failed birth is covered by the backfill on
    // GET /v1/me/moliboo/genesis, which births the companion on first read.
    try {
      await new MolibooGenesisService(this.db).ensureGenesisForAccount(accountId)
    } catch (error) {
      console.error('moliboo genesis birth failed at registration; backfill will cover it', (error as Error).message)
    }

    const result: {
      accountId: string
      primaryHandle: string
      status: string
      verificationChallengeId: string
      verificationExpiresAt: string
      verificationDelivery: {channel: 'email'; recipient: string}
      verificationToken?: string
    } = {
      accountId,
      primaryHandle: handle,
      status: 'pendingVerification',
      verificationChallengeId,
      verificationExpiresAt: verificationChallengeExpiresAt.toISOString(),
      verificationDelivery: {channel: 'email', recipient: maskEmail(email)},
    }
    if (legacyVerificationToken) {
      result.verificationToken = legacyVerificationToken
    }
    return result
  }

  async verifyEmail(
    token: string,
    options: {provisionMailIdentity?: boolean} = {},
  ): Promise<PublicAccount> {
    const row = await this.db
      .selectFrom('greenfield_email_verifications')
      .selectAll()
      .where('token_hash', '=', tokenHash(token))
      .where('consumed_at', 'is', null)
      .executeTakeFirst()
    if (!row || row.expires_at <= new Date()) {
      throw Object.assign(new Error('Invalid or expired verification token'), {code: 'UNAUTHENTICATED'})
    }

    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_email_verifications')
        .set({consumed_at: now})
        .where('verification_id', '=', row.verification_id)
        .execute()
      await this.activateVerifiedEmailInTransaction(trx, row.account_id, now, options)
    })

    const account = await this.getMe(row.account_id)
    if (!account) throw Object.assign(new Error('Account not found'), {code: 'NOT_FOUND'})
    return account
  }

  async verifyEmailCode(input: {challengeId: string; code: string}): Promise<PublicAccount> {
    const verified = await this.challenges.verifyCode({
      challengeId: input.challengeId,
      code: input.code,
      purpose: 'email_verification',
    })
    if (!verified.accountId) throw authError('CHALLENGE_INVALID')
    const accountId = verified.accountId
    await this.db.transaction().execute(async trx => {
      await this.activateVerifiedEmailInTransaction(trx, accountId, verified.consumedAt)
    })
    const account = await this.getMe(accountId)
    if (!account) throw Object.assign(new Error('Account not found'), {code: 'NOT_FOUND'})
    return account
  }

  private async activateVerifiedEmailInTransaction(
    trx: Transaction<Database>,
    accountId: string,
    now: Date,
    options: {provisionMailIdentity?: boolean} = {},
  ): Promise<void> {
    // The welcome email goes out once: only when this verification is the
    // one that activates a still-pending account. A later re-verification
    // (e.g. after a contact-email change) does not re-send it.
    const accountBefore = await trx
      .selectFrom('greenfield_accounts')
      .select('status')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    const isFirstVerification = accountBefore?.status === 'pendingVerification'
    await trx
      .updateTable('greenfield_accounts')
      .set({status: 'active', updated_at: now})
      .where('account_id', '=', accountId)
      .execute()
    await trx
      .updateTable('greenfield_auth_identities')
      .set({verified_at: now, updated_at: now})
      .where('account_id', '=', accountId)
      .where('kind', '=', 'email')
      .execute()
    await this.credentials.forDb(trx).activateEmailOtpMethod(accountId, now)
    await new AuditRepository(trx).append(
      'email.verified',
      {},
      {type: 'greenfield_account', id: accountId, actorId: null},
      {accountId},
    )
    await this.securityEvents.forDb(trx).record({
      accountId,
      eventType: 'contact_email.verified',
      methodType: 'email_otp',
      methodId: `email-otp-${accountId}`,
      severity: 'notice',
      metadata: {},
    })
    if (options.provisionMailIdentity !== false) {
      await this.mailIdentities.queueProvisioningForVerifiedAccount(trx, accountId, now)
    }

    const existingRepository = await trx
      .selectFrom('greenfield_repositories')
      .select('repository_id')
      .where('account_id', '=', accountId)
      .where('name', '=', 'default')
      .executeTakeFirst()

    const account = await trx
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    const identity = await trx
      .selectFrom('greenfield_auth_identities')
      .select(['identifier', 'metadata'])
      .where('account_id', '=', accountId)
      .where('kind', '=', 'email')
      .executeTakeFirst()
    const metadata = identity?.metadata as {displayName?: unknown} | null | undefined
    const displayName =
      typeof metadata?.displayName === 'string' && metadata.displayName.trim()
        ? metadata.displayName.trim()
        : account.primary_handle

    let repositoryId = existingRepository?.repository_id
    if (!repositoryId) {
      repositoryId = uuidv7()
      await trx
        .insertInto('greenfield_repositories')
        .values({
          repository_id: repositoryId,
          account_id: accountId,
          name: 'default',
          head_hash: null,
          revision: 0,
          created_at: now,
          updated_at: now,
        })
        .execute()
      for (const collection of GREENFIELD_INITIAL_COLLECTIONS) {
        await trx
          .insertInto('greenfield_collections')
          .values({
            collection_id: uuidv7(),
            repository_id: repositoryId,
            name: collection,
            schema_id: `${collection}@1`,
            created_at: now,
          })
          .execute()
      }
      await trx
        .insertInto('greenfield_records')
        .values({
          record_id: uuidv7(),
          repository_id: repositoryId,
          collection: 'modula.identity.profile',
          schema_id: 'modula.identity.profile',
          schema_version: 1,
          visibility: 'public',
          data: {displayName, handle: account.primary_handle},
          revision: 1,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        })
        .execute()
    }

    const actorId = `actor-${accountId}`
    const profileId = `profile-${accountId}`
    // P17: an account whose date of birth makes it a teen is private by
    // default — its profile starts followers-only and its safety
    // settings are created with the age-appropriate defaults.
    const teenSafety = this.config.teenSafety ?? TEEN_SAFETY_DEFAULTS
    const accountDob = await trx
      .selectFrom('greenfield_accounts')
      .select('date_of_birth')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    const ageGroup = ageGroupForDateOfBirth(accountDob?.date_of_birth ?? null, now, teenSafety)
    const isTeen = ageGroup === 'teen' || ageGroup === 'young-teen'
    await trx
      .insertInto('actors')
      .values({
        id: actorId,
        account_id: accountId,
        kind: 'person',
        created_at: now,
        updated_at: now,
        deleted_at: null,
        version: 1,
      })
      .onConflict(oc => oc.column('id').doNothing())
      .execute()
    await trx
      .insertInto('profiles')
      .values({
        id: profileId,
        actor_id: actorId,
        handle: account.primary_handle,
        display_name: displayName,
        kind: 'person',
        bio: '',
        avatar_url: null,
        cover_url: null,
        cover_colour: null,
        pronouns: null,
        location_label: null,
        location_visibility: null,
        website_label: null,
        website_url: null,
        website_domain: null,
        website_visibility: null,
        focus_status_id: 'available',
        focus_status_label: 'Available',
        focus_status_message: 'Ready in Modula',
        focus_status_updated_at: now,
        visibility: isTeen ? 'followers' : 'public',
        module_count: 0,
        featured_module_ids: [],
        identity_claims: [],
        joined_at: now,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        version: 1,
      })
      .onConflict(oc => oc.column('id').doNothing())
      .execute()
    if (isTeen) {
      await trx
        .insertInto('greenfield_teen_safety_settings')
        .values({
          actor_id: actorId,
          ...defaultTeenSettingsValues(teenSafety, ageGroup),
          created_at: now,
          updated_at: now,
          version: 1,
        })
        .onConflict(oc => oc.column('actor_id').doNothing())
        .execute()
    }

    if (isFirstVerification && identity?.identifier) {
      await this.mail?.queueWelcome(trx, {
        accountId,
        email: identity.identifier,
        displayName,
        handle: account.primary_handle,
      })
    }
  }

  async resendVerification(
    email: string,
    options: {correlationId?: string; ipHash?: string | null} = {},
  ): Promise<{resent: true} & EmailVerificationChallengeIssue> {
    const normalizedEmail = email.trim().toLowerCase()
    const identity = await this.db
      .selectFrom('greenfield_auth_identities')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_auth_identities.account_id')
      .select([
        'greenfield_auth_identities.account_id',
        'greenfield_auth_identities.metadata',
        'greenfield_accounts.status',
        'greenfield_accounts.primary_handle',
      ])
      .where('kind', '=', 'email')
      .where('identifier', '=', normalizedEmail)
      .executeTakeFirst()
    const deps = {challenges: this.challenges, mail: this.mail, config: this.config}
    const issued = await this.db.transaction().execute(async trx => {
      if (!identity || identity.status !== 'pendingVerification') {
        // Do not leak account existence: return a same-shape, undeliverable decoy.
        return issueDecoyEmailVerification(trx, deps, {
          email: normalizedEmail,
          ipHash: options.ipHash,
          issuedFor: 'registration_verification_resend',
        })
      }
      return issuePendingEmailVerification(trx, deps, {
        accountId: identity.account_id,
        email: normalizedEmail,
        handle: identity.primary_handle,
        identityMetadata: identity.metadata,
        ipHash: options.ipHash,
        correlationId: options.correlationId,
        issuedFor: 'registration_verification_resend',
      })
    })
    return {resent: true, ...issued}
  }

  async changePassword(
    accountId: string,
    input: {currentPassword?: string; newPassword?: string},
    options: {correlationId?: string} = {},
  ): Promise<{changed: true}> {
    const currentPassword = input.currentPassword ?? ''
    const newPassword = input.newPassword ?? ''
    if (newPassword.length < 10) {
      throw Object.assign(new Error('Password must be at least 10 characters'), {code: 'VALIDATION_FAILED'})
    }
    const identity = await this.db
      .selectFrom('greenfield_auth_identities')
      .innerJoin('greenfield_password_credentials', 'greenfield_password_credentials.account_id', 'greenfield_auth_identities.account_id')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_auth_identities.account_id')
      .select([
        'greenfield_auth_identities.identifier',
        'greenfield_auth_identities.metadata',
        'greenfield_password_credentials.password_hash',
        'greenfield_accounts.primary_handle',
      ])
      .where('greenfield_auth_identities.account_id', '=', accountId)
      .where('greenfield_auth_identities.kind', '=', 'email')
      .executeTakeFirst()
    if (!identity || !(await verifyPassword(currentPassword, identity.password_hash))) {
      throw Object.assign(new Error('Current password is invalid'), {code: 'UNAUTHENTICATED'})
    }
    const now = new Date()
    const passwordHash = await hashPassword(newPassword)
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_password_credentials')
        .set({password_hash: passwordHash, params: {algorithm: 'argon2id'}, updated_at: now})
        .where('account_id', '=', accountId)
        .execute()
      await this.credentials.forDb(trx).createPasswordMethod({
        accountId,
        verifiedAt: now,
        metadata: {algorithm: 'argon2id'},
      })
      await trx
        .insertInto('greenfield_session_events')
        .values({
          event_id: uuidv7(),
          session_id: null,
          account_id: accountId,
          event_type: 'password.changed',
          metadata: {},
          created_at: now,
        })
        .execute()
      await this.securityEvents.forDb(trx).record({
        accountId,
        eventType: 'password.changed',
        methodType: 'password',
        methodId: `password-${accountId}`,
        severity: 'warning',
        metadata: {sessionsRevoked: true},
      })
      await this.mail?.queuePasswordChanged(trx, {
        accountId,
        email: identity.identifier,
        displayName: displayNameFromIdentityMetadata(identity.metadata, identity.primary_handle),
        correlationId: options.correlationId,
      })
    })
    return {changed: true}
  }

  async getMe(accountId: string): Promise<PublicAccount | null> {
    const row = await this.db
      .selectFrom('greenfield_accounts')
      .selectAll()
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!row) return null
    const identity = await this.db
      .selectFrom('greenfield_auth_identities')
      .select('identifier')
      .where('account_id', '=', accountId)
      .where('kind', '=', 'email')
      .executeTakeFirst()
    return {
      accountId: row.account_id,
      primaryHandle: row.primary_handle,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      email: identity?.identifier,
    }
  }

  async patchMe(accountId: string, _patch: Record<string, unknown>): Promise<PublicAccount> {
    // Phase 6R: profile fields live in repository records; account row is identity authority.
    const account = await this.getMe(accountId)
    if (!account) throw Object.assign(new Error('Account not found'), {code: 'NOT_FOUND'})
    return account
  }

  async changeHandle(accountId: string, requested: string): Promise<{handle: string; accountId: string}> {
    const handle = validateHandle(requested)
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        // Lock first, resolve inside (design 2.2): the old flow checked
        // availability outside the transaction, saw neither pages nor
        // bots, and 500'd on the profiles unique index.
        await lockHandleForClaim(trx, handle)
        const account = await trx
          .selectFrom('greenfield_accounts')
          .select('primary_handle')
          .where('account_id', '=', accountId)
          .forUpdate()
          .executeTakeFirstOrThrow()
        if (account.primary_handle === handle) throw handleConflict()
        const nextChangeAt = await handleChangeNextAllowedAt(trx, accountId, now)
        if (nextChangeAt) {
          // Pinned code (native #605): HANDLE_CHANGE_COOLDOWN 409,
          // nextChangeAt for the caller's own account only.
          throw Object.assign(new Error('Handle was changed too recently'), {
            code: 'HANDLE_CHANGE_COOLDOWN',
            details: {nextChangeAt: nextChangeAt.toISOString()},
          })
        }
        await assertHandleAvailable(trx, handle, {forAccountId: accountId, allowOwnReclaim: true, now})
        await trx
          .updateTable('greenfield_handles')
          .set({status: 'released', released_at: now, hold_until: releaseHoldUntil(now)})
          .where('handle', '=', account.primary_handle)
          .where('account_id', '=', accountId)
          .where('status', '=', 'active')
          .execute()
        await claimPrimaryHandleRow(trx, handle, accountId, now)
        await trx
          .updateTable('greenfield_accounts')
          .set({primary_handle: handle, updated_at: now})
          .where('account_id', '=', accountId)
          .execute()
        // PRIMARY actor only. The old flow set every profile on the
        // account to the new handle, so any page/secondary identity
        // made the change fail on the unique index — and conceptually
        // it would have clobbered page handles.
        await trx
          .updateTable('profiles')
          .set({handle, updated_at: now})
          .where('actor_id', '=', `actor-${accountId}`)
          .where('deleted_at', 'is', null)
          .execute()
        await trx
          .insertInto('greenfield_handle_history')
          .values({history_id: uuidv7(), account_id: accountId, handle, action: 'changed', created_at: now})
          .execute()
        await new AuditRepository(trx).append(
          'handle.changed',
          {from: account.primary_handle, to: handle},
          {type: 'greenfield_account', id: accountId, actorId: null},
          {accountId},
        )
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw handleConflict()
      throw error
    }
    return {handle, accountId}
  }

  async handleAvailability(requested: string): Promise<{handle: string; available: boolean; reason?: 'invalid' | 'unavailable'}> {
    // Same shape for signup/native compatibility, reimplemented on the
    // one resolver — and no message-grade reasons to unauthenticated
    // callers: reserved, blocked, claimed and held are all simply
    // "unavailable" here. The truthful status needs a signed-in check.
    const resolution = await resolveHandle(this.db, canonicalHandle(requested))
    if (resolution.status === 'available') return {handle: resolution.handle, available: true}
    return {handle: resolution.handle, available: false, reason: resolution.status === 'invalid' ? 'invalid' : 'unavailable'}
  }

  async handleHistory(accountId: string) {
    return this.db
      .selectFrom('greenfield_handle_history')
      .select(['history_id', 'handle', 'action', 'created_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()
  }
}

function maskEmail(email: string): string {
  const [local = '', domain = 'unknown'] = email.split('@')
  if (local.length <= 1) return `*@${domain}`
  return `${local[0]}${'•'.repeat(Math.min(5, Math.max(1, local.length - 1)))}@${domain}`
}
