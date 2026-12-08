import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {evaluateBadgesForActor} from '../domains/identity-transfer/badges.js'
import {invalidatePublicIdentity, VERIFICATION_TYPES, type VerificationType} from './badges.js'

export type TrustedVerifierOrgStatus = 'pending' | 'active' | 'suspended' | 'revoked'
export type TrustedVerificationState = 'active' | 'revoked' | 'expired'

/** Grants expire at most two years out; the service enforces the bound. */
const MAX_GRANT_DAYS = 730
const MAX_ORG_NAME = 120
const MAX_NOTE = 1000

/**
 * Trusted-verifier organisations (Bluesky Trusted Verifiers model).
 *
 * An approved organisation verifies accounts directly, inside the scope of
 * verification types it was approved for. The organisation's own account
 * carries the scalloped badge (trusted_verifier_scallop); accounts it
 * verifies carry their type's normal mark plus verifiedBy provenance.
 *
 * Lifecycle: an operator creates the org (pending) and an operator approves
 * it (active). Suspended orgs keep their grants but cannot grant more and
 * their scallop is hidden; revoking an org revokes every grant it made.
 * Members (owner + designated verifiers) grant on the org's behalf; only
 * the org's own account gets the scallop.
 *
 * Admin surfaces follow the existing verification pattern: they are QA-gated
 * (verificationQaReviewEnabled, refused in production) until a production
 * admin console exists. The grant/revoke paths are the live moderation
 * surface and are member-gated, not QA-gated.
 */
export class TrustedVerifierService {
  constructor(private readonly db: ModulaDb) {}

  // -- public directory -------------------------------------------------

  async listPublicOrgs() {
    const rows = await this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .leftJoin('greenfield_trusted_verifications', join =>
        join
          .onRef('greenfield_trusted_verifications.org_id', '=', 'greenfield_trusted_verifier_orgs.org_id')
          .on('greenfield_trusted_verifications.state', '=', 'active'),
      )
      .select([
        'greenfield_trusted_verifier_orgs.org_id',
        'greenfield_trusted_verifier_orgs.name',
        'greenfield_trusted_verifier_orgs.slug',
        'greenfield_trusted_verifier_orgs.website',
        'greenfield_trusted_verifier_orgs.scope_types',
        ({fn}) => fn.count<number>('greenfield_trusted_verifications.verification_id').as('verified_count'),
      ])
      .where('greenfield_trusted_verifier_orgs.status', '=', 'active')
      .groupBy([
        'greenfield_trusted_verifier_orgs.org_id',
        'greenfield_trusted_verifier_orgs.name',
        'greenfield_trusted_verifier_orgs.slug',
        'greenfield_trusted_verifier_orgs.website',
        'greenfield_trusted_verifier_orgs.scope_types',
      ])
      .orderBy('greenfield_trusted_verifier_orgs.name')
      .execute()
    return rows.map(row => ({
      orgId: row.org_id,
      name: row.name,
      slug: row.slug,
      website: row.website,
      scopeTypes: row.scope_types,
      verifiedCount: Number(row.verified_count),
      mark: 'trusted_verifier_scallop' as const,
    }))
  }

  async getPublicOrg(orgId: string) {
    const org = await this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_trusted_verifier_orgs.owner_account_id')
      .select([
        'greenfield_trusted_verifier_orgs.org_id',
        'greenfield_trusted_verifier_orgs.name',
        'greenfield_trusted_verifier_orgs.slug',
        'greenfield_trusted_verifier_orgs.website',
        'greenfield_trusted_verifier_orgs.scope_types',
        'greenfield_trusted_verifier_orgs.status',
        'greenfield_accounts.primary_handle as owner_handle',
      ])
      .where('greenfield_trusted_verifier_orgs.org_id', '=', orgId)
      .where('greenfield_trusted_verifier_orgs.status', '=', 'active')
      .executeTakeFirst()
    if (!org) notFound('Trusted verifier organisation not found')
    const grants = await this.db
      .selectFrom('greenfield_trusted_verifications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_trusted_verifications.account_id')
      .select([
        'greenfield_trusted_verifications.verification_id',
        'greenfield_trusted_verifications.verification_type',
        'greenfield_trusted_verifications.granted_at',
        'greenfield_trusted_verifications.expires_at',
        'greenfield_accounts.primary_handle as handle',
      ])
      .where('greenfield_trusted_verifications.org_id', '=', orgId)
      .where('greenfield_trusted_verifications.state', '=', 'active')
      .orderBy('greenfield_trusted_verifications.granted_at', 'desc')
      .limit(100)
      .execute()
    return {
      orgId: org.org_id,
      name: org.name,
      slug: org.slug,
      website: org.website,
      scopeTypes: org.scope_types,
      ownerHandle: org.owner_handle,
      mark: 'trusted_verifier_scallop' as const,
      verifiedAccounts: grants.map(row => ({
        verificationId: row.verification_id,
        handle: row.handle,
        type: row.verification_type,
        grantedAt: row.granted_at.toISOString(),
        expiresAt: row.expires_at?.toISOString() ?? null,
      })),
    }
  }

  /** The org (if any) an account owns — for the verification status block. */
  async orgOwnedBy(accountId: string) {
    const row = await this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .select(['org_id', 'name', 'status'])
      .where('owner_account_id', '=', accountId)
      .where('status', 'in', ['active', 'suspended'])
      .executeTakeFirst()
    if (!row) return null
    return {
      orgId: row.org_id,
      name: row.name,
      status: row.status as 'active' | 'suspended',
      // Suspended orgs keep their grants but lose the scallop until reactivated.
      mark: (row.status === 'active' ? 'trusted_verifier_scallop' : null) as 'trusted_verifier_scallop' | null,
    }
  }

  // -- admin: organisations ----------------------------------------------

  async listOrgsForAdmin(state?: string) {
    let query = this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_trusted_verifier_orgs.owner_account_id')
      .select([
        'greenfield_trusted_verifier_orgs.org_id',
        'greenfield_trusted_verifier_orgs.name',
        'greenfield_trusted_verifier_orgs.slug',
        'greenfield_trusted_verifier_orgs.status',
        'greenfield_trusted_verifier_orgs.scope_types',
        'greenfield_trusted_verifier_orgs.created_at',
        'greenfield_accounts.primary_handle as owner_handle',
      ])
      .orderBy('greenfield_trusted_verifier_orgs.created_at', 'desc')
    if (state) query = query.where('greenfield_trusted_verifier_orgs.status', '=', state as TrustedVerifierOrgStatus)
    const rows = await query.execute()
    return rows.map(row => ({
      orgId: row.org_id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      scopeTypes: row.scope_types,
      ownerHandle: row.owner_handle,
      createdAt: row.created_at.toISOString(),
    }))
  }

  async createOrg(adminActorId: string, input: Record<string, unknown>) {
    const name = requiredText(input.name, MAX_ORG_NAME)
    const slug = String(input.slug ?? '')
      .trim()
      .toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]{2,79}$/.test(slug)) invalid('slug must be 3-80 characters: lowercase letters, digits, _ or -')
    const website = optionalText(input.website, 255)
    if (website && !/^https?:\/\//.test(website)) invalid('website must start with http:// or https://')
    const ownerHandle = String(input.ownerHandle ?? '').replace(/^@/, '').trim()
    if (!ownerHandle) invalid('ownerHandle is required')
    const scope = input.scopeTypes
    if (!Array.isArray(scope) || scope.length === 0) invalid('scopeTypes must be a non-empty list')
    const scopeTypes = [...new Set(scope.map(value => String(value)))] as VerificationType[]
    for (const type of scopeTypes) {
      if (!VERIFICATION_TYPES.includes(type)) invalid(`scopeTypes must be ${VERIFICATION_TYPES.join(', ')}`)
    }
    const owner = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where(sql`lower(primary_handle)`, '=', ownerHandle.toLowerCase())
      .executeTakeFirst()
    if (!owner) notFound('Owner account not found')
    const slugTaken = await this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .select('org_id')
      .where('slug', '=', slug)
      .where('status', '<>', 'revoked')
      .executeTakeFirst()
    if (slugTaken) conflict('A trusted verifier organisation already uses this slug')
    const ownerTaken = await this.db
      .selectFrom('greenfield_trusted_verifier_orgs')
      .select('org_id')
      .where('owner_account_id', '=', owner.account_id)
      .where('status', 'in', ['pending', 'active', 'suspended'])
      .executeTakeFirst()
    if (ownerTaken) conflict('This account already owns a trusted verifier organisation')
    const orgId = uuidv7()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_trusted_verifier_orgs')
        .values({
          org_id: orgId,
          name,
          slug,
          owner_account_id: owner.account_id,
          website,
          scope_types: scopeTypes,
          status: 'pending',
          created_by_actor_id: adminActorId,
          reviewer_actor_id: null,
          review_reason: null,
          revision: 1,
          created_at: now,
          updated_at: now,
        })
        .execute()
      await trx
        .insertInto('greenfield_trusted_verifier_members')
        .values({org_id: orgId, account_id: owner.account_id, role: 'owner', state: 'active', added_by_actor_id: adminActorId, created_at: now, updated_at: now})
        .execute()
    })
    return this.presentOrg(orgId)
  }

  async transitionOrg(adminActorId: string, orgId: string, input: Record<string, unknown>) {
    const org = await this.db.selectFrom('greenfield_trusted_verifier_orgs').selectAll().where('org_id', '=', orgId).executeTakeFirst()
    if (!org) notFound('Trusted verifier organisation not found')
    const action = String(input.action ?? '')
    const next: TrustedVerifierOrgStatus | null =
      action === 'approve' && org.status === 'pending'
        ? 'active'
        : action === 'reject' && org.status === 'pending'
          ? 'revoked'
          : action === 'suspend' && org.status === 'active'
            ? 'suspended'
            : action === 'reactivate' && org.status === 'suspended'
              ? 'active'
              : action === 'revoke' && (org.status === 'active' || org.status === 'suspended')
                ? 'revoked'
                : null
    if (!next) conflict(`Transition ${action || '(missing)'} is not allowed from ${org.status}`)
    const reason = optionalText(input.reason, MAX_NOTE)
    if (['reject', 'suspend', 'revoke'].includes(action) && !reason) invalid('reason is required for this transition')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_trusted_verifier_orgs')
        .set({status: next, reviewer_actor_id: adminActorId, review_reason: reason, revision: org.revision + 1, updated_at: now})
        .where('org_id', '=', orgId)
        .where('revision', '=', org.revision)
        .executeTakeFirstOrThrow()
      if (next === 'revoked') {
        // Revoking an org revokes every verification it granted.
        const grants = await trx
          .selectFrom('greenfield_trusted_verifications')
          .select(['verification_id', 'account_id'])
          .where('org_id', '=', orgId)
          .where('state', '=', 'active')
          .execute()
        for (const grant of grants) {
          await this.revokeGrantInTransaction(trx as unknown as ModulaDb, {orgId, verificationId: grant.verification_id, accountId: grant.account_id, actorId: adminActorId, reason: `Trusted verifier organisation revoked: ${reason ?? ''}`.slice(0, MAX_NOTE), now})
        }
      }
    })
    await this.invalidateOrgAccounts(orgId)
    return this.presentOrg(orgId)
  }

  async addMember(adminActorId: string, orgId: string, input: Record<string, unknown>) {
    const org = await this.db.selectFrom('greenfield_trusted_verifier_orgs').selectAll().where('org_id', '=', orgId).executeTakeFirst()
    if (!org) notFound('Trusted verifier organisation not found')
    if (org.status === 'pending') conflict('Members can only be added once an organisation is approved')
    if (org.status === 'revoked') conflict('A revoked organisation cannot take members')
    const handle = String(input.handle ?? '').replace(/^@/, '').trim()
    if (!handle) invalid('handle is required')
    const role = String(input.role ?? 'verifier')
    if (role !== 'verifier') invalid('role must be verifier')
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where(sql`lower(primary_handle)`, '=', handle.toLowerCase())
      .executeTakeFirst()
    if (!account) notFound('Account not found')
    const now = new Date()
    await this.db
      .insertInto('greenfield_trusted_verifier_members')
      .values({org_id: orgId, account_id: account.account_id, role: 'verifier', state: 'active', added_by_actor_id: adminActorId, created_at: now, updated_at: now})
      .onConflict(oc => oc.columns(['org_id', 'account_id']).doUpdateSet({role: 'verifier', state: 'active', updated_at: now}))
      .execute()
    return {orgId, accountId: account.account_id, handle, role: 'verifier', state: 'active'}
  }

  async removeMember(adminActorId: string, orgId: string, handle: string) {
    const normalized = handle.replace(/^@/, '').toLowerCase()
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where(sql`lower(primary_handle)`, '=', normalized)
      .executeTakeFirst()
    if (!account) notFound('Account not found')
    const member = await this.db
      .selectFrom('greenfield_trusted_verifier_members')
      .selectAll()
      .where('org_id', '=', orgId)
      .where('account_id', '=', account.account_id)
      .executeTakeFirst()
    if (!member) notFound('Member not found')
    if (member.role === 'owner') conflict('The organisation owner cannot be removed')
    if (member.state === 'revoked') conflict('Member is already revoked')
    await this.db
      .updateTable('greenfield_trusted_verifier_members')
      .set({state: 'revoked', updated_at: new Date()})
      .where('org_id', '=', orgId)
      .where('account_id', '=', account.account_id)
      .execute()
    return {orgId, accountId: account.account_id, handle: normalized, role: member.role, state: 'revoked'}
  }

  // -- member: grants ------------------------------------------------------

  async isActiveMember(accountId: string, orgId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('greenfield_trusted_verifier_members')
      .select('account_id')
      .where('org_id', '=', orgId)
      .where('account_id', '=', accountId)
      .where('state', '=', 'active')
      .executeTakeFirst()
    return Boolean(row)
  }

  async requireActiveMember(accountId: string, orgId: string, options: {allowSuspendedOrg?: boolean} = {}) {
    const org = await this.db.selectFrom('greenfield_trusted_verifier_orgs').select('status').where('org_id', '=', orgId).executeTakeFirst()
    if (!org) notFound('Trusted verifier organisation not found')
    if (org.status === 'revoked') conflict('Organisation is revoked and cannot verify accounts')
    if (org.status !== 'active' && !options.allowSuspendedOrg) conflict(`Organisation is ${org.status} and cannot verify accounts`)
    if (!(await this.isActiveMember(accountId, orgId))) forbidden('Only an active member of this organisation can verify accounts')
  }

  async grantVerification(actorId: string, accountId: string, orgId: string, input: Record<string, unknown>) {
    await this.requireActiveMember(accountId, orgId)
    const org = await this.db.selectFrom('greenfield_trusted_verifier_orgs').selectAll().where('org_id', '=', orgId).executeTakeFirstOrThrow()
    const type = String(input.type ?? '') as VerificationType
    if (!VERIFICATION_TYPES.includes(type)) invalid(`type must be ${VERIFICATION_TYPES.join(', ')}`)
    if (!org.scope_types.includes(type)) conflict(`Organisation is not approved to verify ${type} accounts`)
    const targetHandle = String(input.handle ?? '').replace(/^@/, '').trim()
    if (!targetHandle) invalid('handle is required')
    const note = optionalText(input.note, MAX_NOTE)
    const expiresAt = input.expiresAt == null ? null : parseDate(input.expiresAt)
    const now = new Date()
    if (expiresAt) {
      if (expiresAt <= now) invalid('expiresAt must be in the future')
      if (expiresAt.getTime() - now.getTime() > MAX_GRANT_DAYS * 24 * 60 * 60 * 1000) invalid(`expiresAt must be within ${MAX_GRANT_DAYS} days`)
    }
    const target = await this.db
      .selectFrom('greenfield_accounts')
      .select('account_id')
      .where(sql`lower(primary_handle)`, '=', targetHandle.toLowerCase())
      .executeTakeFirst()
    if (!target) notFound('Account not found')
    if (target.account_id === org.owner_account_id) conflict('An organisation cannot verify its own account')
    const status = await this.db
      .selectFrom('greenfield_verification_statuses')
      .select(['state', 'verification_type', 'revision'])
      .where('account_id', '=', target.account_id)
      .executeTakeFirst()
    if (status?.state === 'verified') conflict('Account is already verified')
    if (status && !['unverified', 'denied', 'revoked'].includes(status.state)) {
      conflict(`Account has a ${status.state} verification and cannot be verified by a trusted verifier`)
    }
    const existingGrant = await this.db
      .selectFrom('greenfield_trusted_verifications')
      .select('verification_id')
      .where('account_id', '=', target.account_id)
      .where('state', '=', 'active')
      .executeTakeFirst()
    if (existingGrant) conflict('Account already has an active trusted verification')
    const verificationId = uuidv7()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_trusted_verifications')
        .values({
          verification_id: verificationId,
          org_id: orgId,
          account_id: target.account_id,
          verification_type: type,
          state: 'active',
          granted_by_actor_id: actorId,
          evidence_note: note,
          granted_at: now,
          expires_at: expiresAt,
          revoked_at: null,
          revoke_reason: null,
          revision: 1,
          created_at: now,
          updated_at: now,
        })
        .execute()
      await trx
        .insertInto('greenfield_verification_statuses')
        .values({
          account_id: target.account_id,
          state: 'verified',
          verification_type: type,
          active_application_id: null,
          effective_at: now,
          reverification_due_at: expiresAt,
          // Insert path only (no status row exists): revision 1. The
          // onConflict path increments server-side, so this value is never
          // used when a row already exists.
          revision: 1,
          updated_at: now,
          verified_via: 'trusted_verifier',
          verified_by_org_id: orgId,
        })
        .onConflict(oc =>
          oc.column('account_id').doUpdateSet({
            state: 'verified',
            verification_type: type,
            active_application_id: null,
            effective_at: now,
            reverification_due_at: expiresAt,
            revision: sql<number>`greenfield_verification_statuses.revision + 1`,
            updated_at: now,
            verified_via: 'trusted_verifier',
            verified_by_org_id: orgId,
          }),
        )
        .execute()
      await this.insertEvent(trx as unknown as ModulaDb, {
        accountId: target.account_id,
        eventType: 'trusted_verification_granted',
        from: status?.state ?? 'unverified',
        to: 'verified',
        actorId,
        reason: note,
        metadata: {orgId, verificationId, type},
      })
    })
    await this.invalidateAccount(target.account_id)
    return this.presentGrant(verificationId)
  }

  async revokeGrant(actorId: string, accountId: string, orgId: string, verificationId: string, input: Record<string, unknown>) {
    // Revocation stays available while the org is suspended: taking a
    // verification away is a safety action, not a new grant.
    await this.requireActiveMember(accountId, orgId, {allowSuspendedOrg: true})
    const reason = requiredText(input.reason, MAX_NOTE)
    const grant = await this.db
      .selectFrom('greenfield_trusted_verifications')
      .selectAll()
      .where('verification_id', '=', verificationId)
      .where('org_id', '=', orgId)
      .executeTakeFirst()
    if (!grant) notFound('Trusted verification not found')
    if (grant.state !== 'active') conflict(`Trusted verification is already ${grant.state}`)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await this.revokeGrantInTransaction(trx as unknown as ModulaDb, {orgId, verificationId, accountId: grant.account_id, actorId, reason, now})
    })
    await this.invalidateAccount(grant.account_id)
    return this.presentGrant(verificationId)
  }

  // -- internals ------------------------------------------------------------

  private async revokeGrantInTransaction(
    trx: ModulaDb,
    input: {orgId: string; verificationId: string; accountId: string; actorId: string; reason: string; now: Date},
  ) {
    await trx
      .updateTable('greenfield_trusted_verifications')
      .set({state: 'revoked', revoked_at: input.now, revoke_reason: input.reason, revision: sql<number>`greenfield_trusted_verifications.revision + 1`, updated_at: input.now})
      .where('verification_id', '=', input.verificationId)
      .where('state', '=', 'active')
      .execute()
    // Only roll the public status back when it still points at this grant.
    // If the account was re-verified through an application meanwhile, the
    // status belongs to that application now and must be left alone.
    const status = await trx
      .selectFrom('greenfield_verification_statuses')
      .select(['state', 'verified_by_org_id'])
      .where('account_id', '=', input.accountId)
      .executeTakeFirst()
    if (status?.state === 'verified' && status.verified_by_org_id === input.orgId) {
      await trx
        .updateTable('greenfield_verification_statuses')
        .set({
          state: 'revoked',
          verification_type: null,
          active_application_id: null,
          effective_at: input.now,
          reverification_due_at: null,
          revision: sql<number>`greenfield_verification_statuses.revision + 1`,
          updated_at: input.now,
          verified_via: null,
          verified_by_org_id: null,
        })
        .where('account_id', '=', input.accountId)
        .execute()
    }
    await this.insertEvent(trx, {
      accountId: input.accountId,
      eventType: 'trusted_verification_revoked',
      from: status?.state ?? 'verified',
      to: 'revoked',
      actorId: input.actorId,
      reason: input.reason,
      metadata: {orgId: input.orgId, verificationId: input.verificationId},
    })
  }

  private async presentOrg(orgId: string) {
    const row = await this.db.selectFrom('greenfield_trusted_verifier_orgs').selectAll().where('org_id', '=', orgId).executeTakeFirstOrThrow()
    const members = await this.db
      .selectFrom('greenfield_trusted_verifier_members')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_trusted_verifier_members.account_id')
      .select(['greenfield_trusted_verifier_members.role', 'greenfield_trusted_verifier_members.state', 'greenfield_accounts.primary_handle as handle'])
      .where('greenfield_trusted_verifier_members.org_id', '=', orgId)
      .execute()
    return {
      orgId: row.org_id,
      name: row.name,
      slug: row.slug,
      website: row.website,
      scopeTypes: row.scope_types,
      status: row.status,
      ownerAccountId: row.owner_account_id,
      reviewReason: row.review_reason,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      members: members.map(member => ({handle: member.handle, role: member.role, state: member.state})),
    }
  }

  private async presentGrant(verificationId: string) {
    const row = await this.db
      .selectFrom('greenfield_trusted_verifications')
      .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_trusted_verifications.account_id')
      .select([
        'greenfield_trusted_verifications.verification_id',
        'greenfield_trusted_verifications.org_id',
        'greenfield_trusted_verifications.verification_type',
        'greenfield_trusted_verifications.state',
        'greenfield_trusted_verifications.evidence_note',
        'greenfield_trusted_verifications.granted_at',
        'greenfield_trusted_verifications.expires_at',
        'greenfield_trusted_verifications.revoked_at',
        'greenfield_trusted_verifications.revoke_reason',
        'greenfield_accounts.primary_handle as handle',
      ])
      .where('greenfield_trusted_verifications.verification_id', '=', verificationId)
      .executeTakeFirstOrThrow()
    return {
      verificationId: row.verification_id,
      orgId: row.org_id,
      handle: row.handle,
      type: row.verification_type,
      state: row.state,
      evidenceNote: row.evidence_note,
      grantedAt: row.granted_at.toISOString(),
      expiresAt: row.expires_at?.toISOString() ?? null,
      revokedAt: row.revoked_at?.toISOString() ?? null,
      revokeReason: row.revoke_reason,
    }
  }

  private async insertEvent(
    db: ModulaDb,
    input: {accountId: string; eventType: string; from: string | null; to: string; actorId: string; reason: string | null; metadata: Record<string, unknown>},
  ) {
    await db
      .insertInto('greenfield_verification_events')
      .values({
        event_id: uuidv7(),
        account_id: input.accountId,
        application_id: null,
        appeal_id: null,
        event_type: input.eventType,
        from_state: input.from,
        to_state: input.to,
        actor_id: input.actorId,
        reason: input.reason,
        audit_metadata: input.metadata,
        occurred_at: new Date(),
      })
      .execute()
  }

  private async invalidateAccount(accountId: string) {
    const actors = await this.db.selectFrom('actors').select('id').where('account_id', '=', accountId).execute()
    invalidatePublicIdentity(actors.map(row => row.id))
    try { await evaluateBadgesForActor(this.db, `actor-${accountId}`) } catch { /* badge evaluation never blocks a verification change */ }
  }

  private async invalidateOrgAccounts(orgId: string) {
    const rows = await this.db
      .selectFrom('greenfield_trusted_verifications')
      .select('account_id')
      .where('org_id', '=', orgId)
      .execute()
    const owner = await this.db.selectFrom('greenfield_trusted_verifier_orgs').select('owner_account_id').where('org_id', '=', orgId).executeTakeFirst()
    const accountIds = [...new Set([...rows.map(row => row.account_id), ...(owner ? [owner.owner_account_id] : [])])]
    for (const accountId of accountIds) await this.invalidateAccount(accountId)
  }
}

function optionalText(value: unknown, max: number) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  if (text.length > max) invalid(`Text exceeds ${max} characters`)
  return text
}
function requiredText(value: unknown, max: number) {
  const text = optionalText(value, max)
  if (!text) invalid('statement is required')
  return text
}
function parseDate(value: unknown) {
  const date = new Date(String(value))
  if (Number.isNaN(date.getTime())) invalid('Invalid timestamp')
  return date
}
function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}
function conflict(message: string): never {
  throw Object.assign(new Error(message), {code: 'CONFLICT'})
}
function notFound(message: string): never {
  throw Object.assign(new Error(message), {code: 'NOT_FOUND'})
}
function forbidden(message: string): never {
  throw Object.assign(new Error(message), {code: 'FORBIDDEN'})
}
