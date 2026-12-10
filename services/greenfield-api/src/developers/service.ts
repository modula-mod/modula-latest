import type {
  AdminOrganisationDto,
  AdminProgrammeEnrolmentDto,
  AdminPublisherDto,
  CursorPage,
  DeveloperBoardDto,
  DeveloperOrganisationRole,
  DeveloperProductDto,
  DeveloperProductKind,
  DeveloperProductVisibility,
  DeveloperProgrammeState,
  DeveloperPublisherOwnerDto,
  InstallCodeDto,
  InstallCodeSummaryDto,
  InstallGrantDto,
} from '@modula/api-contracts'
import {createPublicKey} from 'node:crypto'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {generateInstallCode, hashInstallCode, normalizeInstallCode} from './install-codes.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {decodeCursor, parseLimit, toCursorPage} from '../transport/pagination.js'

const PRODUCT_KINDS = new Set<DeveloperProductKind>(['module', 'addon', 'plugin', 'function', 'tool', 'widget', 'connector', 'backend-service', 'backend-engine', 'game-module', 'service', 'engine', 'game', 'integration', 'theme'])
const VISIBILITIES = new Set<DeveloperProductVisibility>(['PRIVATE', 'INTERNAL', 'UNLISTED', 'BETA', 'PUBLIC'])
const PRODUCT_STATES = new Set(['DRAFT', 'ACTIVE', 'SUSPENDED', 'ARCHIVED'])
const PROGRAMME_STATES = new Set<DeveloperProgrammeState>(['NOT_ENROLLED', 'PENDING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'TERMINATED'])

/**
 * Builder Programme step 5: the organisation role set. DESIGNER edits a
 * product's listing and drafts its announcements; it never touches code,
 * builds, releases, signing or publishing (PLAN.md §2.2). This is the one
 * allowlist for the role set — the enforcement lists below are subsets of
 * it, not per-call-site copies of the list.
 */
export const ORGANISATION_ROLES = ['OWNER', 'ADMIN', 'DESIGNER', 'DEVELOPER', 'RELEASE_MANAGER', 'VIEWER'] as const
/** Roles an OWNER/ADMIN may invite: every role except OWNER itself. */
const INVITABLE_ORGANISATION_ROLES: readonly string[] = ORGANISATION_ROLES.filter(role => role !== 'OWNER')
/** Product writes: sources, builds, releases, test groups, reviews. */
const PRODUCT_WRITE_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER']
/** Listing writes: product title/description. RELEASE_MANAGER is not a listing role; DESIGNER is. */
const PRODUCT_LISTING_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'DESIGNER', 'DEVELOPER']
/** Publisher authority: publish, signing, release and namespace paths. DESIGNER is deliberately excluded. */
const PUBLISHER_ACCESS_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER']
/** Listing/draft authority on a publisher: publisher access plus DESIGNER. */
const PUBLISHER_LISTING_ACCESS_ROLES: readonly string[] = [...PUBLISHER_ACCESS_ROLES, 'DESIGNER']

export class DeveloperService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async board(accountId: string): Promise<DeveloperBoardDto> {
    const [profile, memberships, programme, products] = await Promise.all([
      this.db.selectFrom('greenfield_developer_profiles').selectAll().where('account_id', '=', accountId).executeTakeFirst(),
      this.db.selectFrom('greenfield_developer_organisation_memberships as m')
        .innerJoin('greenfield_developer_organisations as o', 'o.organisation_id', 'm.organisation_id')
        .select(['o.organisation_id', 'o.slug', 'o.display_name', 'm.role', 'm.state'])
        .where('m.account_id', '=', accountId).where('m.state', '!=', 'REMOVED').execute(),
      this.db.selectFrom('greenfield_developer_programme_memberships').selectAll().where('account_id', '=', accountId).executeTakeFirst(),
      this.listProducts(accountId),
    ])
    const productIds = products.map(product => product.productId)
    const counts = productIds.length === 0 ? {builds: 0, releases: 0, testers: 0, pendingReviews: 0} : {
      builds: Number((await this.db.selectFrom('greenfield_developer_builds').select(({fn}) => fn.countAll().as('count')).where('product_id', 'in', productIds).executeTakeFirstOrThrow()).count),
      releases: Number((await this.db.selectFrom('greenfield_developer_releases').select(({fn}) => fn.countAll().as('count')).where('product_id', 'in', productIds).executeTakeFirstOrThrow()).count),
      testers: Number((await this.db.selectFrom('greenfield_developer_test_groups as g').innerJoin('greenfield_developer_test_group_members as m', 'm.test_group_id', 'g.test_group_id').select(({fn}) => fn.count('m.account_id').distinct().as('count')).where('g.product_id', 'in', productIds).where('m.state', '=', 'ACTIVE').executeTakeFirstOrThrow()).count),
      pendingReviews: Number((await this.db.selectFrom('greenfield_developer_review_submissions').select(({fn}) => fn.countAll().as('count')).where('product_id', 'in', productIds).where('state', 'in', ['SUBMITTED', 'AUTOMATED_REVIEW', 'MANUAL_REVIEW', 'CHANGES_REQUIRED']).executeTakeFirstOrThrow()).count),
    }
    return {
      profile: profile ? {accountId: profile.account_id, displayName: profile.display_name, biography: profile.biography, website: profile.website, status: profile.status, createdAt: profile.created_at.toISOString(), updatedAt: profile.updated_at.toISOString()} : null,
      organisations: memberships.map(row => ({organisationId: row.organisation_id, slug: row.slug, displayName: row.display_name, role: row.role, state: row.state})),
      programme: programme ? {state: programme.state, stateReason: programme.state_reason} : null,
      products,
      counts: {products: products.length, ...counts},
    }
  }

  async upsertProfile(accountId: string, input: {displayName?: unknown; biography?: unknown; website?: unknown}) {
    const displayName = requiredText(input.displayName, 120, 'Display name is required')
    const biography = optionalText(input.biography, 2_000)
    const website = optionalHttpsUrl(input.website)
    const now = new Date()
    const row = await this.db.insertInto('greenfield_developer_profiles').values({account_id: accountId, display_name: displayName, biography, website, status: 'ACTIVE', created_at: now, updated_at: now})
      .onConflict(oc => oc.column('account_id').doUpdateSet({display_name: displayName, biography, website, updated_at: now}))
      .returningAll().executeTakeFirstOrThrow()
    return {accountId: row.account_id, displayName: row.display_name, biography: row.biography, website: row.website, status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
  }

  async createOrganisation(accountId: string, input: {slug?: unknown; displayName?: unknown}) {
    const slug = requiredText(input.slug, 63, 'Organisation slug is required').toLowerCase()
    if (!/^[a-z][a-z0-9-]{2,62}$/.test(slug)) invalid('Invalid organisation slug')
    const displayName = requiredText(input.displayName, 120, 'Organisation display name is required')
    const organisationId = uuidv7()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_developer_organisations').values({organisation_id: organisationId, slug, display_name: displayName, status: 'ACTIVE', created_by_account_id: accountId, created_at: now, updated_at: now}).execute()
      await trx.insertInto('greenfield_developer_organisation_memberships').values({membership_id: uuidv7(), organisation_id: organisationId, account_id: accountId, role: 'OWNER', state: 'ACTIVE', invited_by_account_id: accountId, created_at: now, updated_at: now}).execute()
      await new AuditRepository(trx).append('developer.organisation.created', {slug}, {type: 'developerOrganisation', id: organisationId})
    })
    return {organisationId, slug, displayName, role: 'OWNER' as const, state: 'ACTIVE' as const}
  }

  async inviteOrganisationMember(accountId: string, organisationId: string, input: {accountId?: unknown; role?: unknown}) {
    await this.requireOrganisationRole(accountId, organisationId, ['OWNER', 'ADMIN'])
    const invitedAccountId = requiredText(input.accountId, 120, 'Member account is required')
    const role = String(input.role)
    if (!INVITABLE_ORGANISATION_ROLES.includes(role)) invalid('Invalid organisation role')
    const target = await this.db.selectFrom('greenfield_accounts').select('account_id').where('account_id', '=', invitedAccountId).executeTakeFirst()
    if (!target) notFound('Member account not found')
    const now = new Date()
    return this.db.insertInto('greenfield_developer_organisation_memberships').values({membership_id: uuidv7(), organisation_id: organisationId, account_id: invitedAccountId, role: role as any, state: 'INVITED', invited_by_account_id: accountId, created_at: now, updated_at: now})
      .onConflict(oc => oc.columns(['organisation_id', 'account_id']).doUpdateSet({role: role as any, state: 'INVITED', invited_by_account_id: accountId, updated_at: now})).returningAll().executeTakeFirstOrThrow()
  }

  async acceptOrganisationInvitation(accountId: string, organisationId: string) {
    const row = await this.db.updateTable('greenfield_developer_organisation_memberships').set({state: 'ACTIVE', updated_at: new Date()}).where('organisation_id', '=', organisationId).where('account_id', '=', accountId).where('state', '=', 'INVITED').returningAll().executeTakeFirst()
    if (!row) notFound('Organisation invitation not found')
    return row
  }

  /**
   * DESIGN §7 (module dependencies / Builder Programme read routes): the
   * publishers the caller owns — a direct ACCOUNT owner row, or an
   * ORGANISATION owner row for an organisation the caller is an ACTIVE
   * member of — each with its namespaces and verification status.
   * Read-only; no new tables.
   */
  async listOwnPublishers(accountId: string) {
    const organisationIds = await this.activeOrganisationIds(accountId)
    let ownersQuery = this.db.selectFrom('greenfield_publisher_owners').select('publisher_id').where('account_id', '=', accountId)
    const directOwners = await ownersQuery.execute()
    const orgOwners = organisationIds.length === 0 ? [] : await this.db.selectFrom('greenfield_publisher_owners').select('publisher_id').where('organisation_id', 'in', organisationIds).execute()
    const publisherIds = [...new Set([...directOwners, ...orgOwners].map(row => row.publisher_id))].sort()
    if (publisherIds.length === 0) return []
    const [publishers, namespaceRows] = await Promise.all([
      this.db.selectFrom('greenfield_publishers').selectAll().where('publisher_id', 'in', publisherIds).execute(),
      this.db.selectFrom('greenfield_publisher_namespaces').selectAll().where('publisher_id', 'in', publisherIds).orderBy('namespace', 'asc').execute(),
    ])
    const namespacesByPublisher = new Map<string, Array<{namespace: string; verified: boolean; status: string; verificationStatus: string}>>()
    for (const row of namespaceRows) {
      const verified = row.verified_at !== null && row.revoked_at === null
      const list = namespacesByPublisher.get(row.publisher_id) ?? []
      list.push({namespace: row.namespace, verified, status: verified ? 'verified' : 'pending', verificationStatus: verified ? 'verified' : 'pending'})
      namespacesByPublisher.set(row.publisher_id, list)
    }
    const byId = new Map(publishers.map(row => [row.publisher_id, row]))
    return publisherIds.flatMap(publisherId => {
      const row = byId.get(publisherId)
      if (!row) return []
      return [{
        publisherId: row.publisher_id,
        displayName: row.display_name,
        website: row.website,
        status: row.status,
        trustLevel: row.trust_level,
        verificationStatus: row.verified_at ? 'verified' : 'pending',
        verifiedAt: row.verified_at ? row.verified_at.toISOString() : null,
        namespaces: namespacesByPublisher.get(publisherId) ?? [],
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }]
    })
  }

  /** The caller's publisher-scoped grant episodes, including closed history. */
  async listOwnSigningGrants(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_publisher_signing_grants').selectAll()
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()
    const now = new Date()
    return rows.map(row => ({
      authorizationId: row.grant_id,
      grantId: row.grant_id,
      publisherId: row.publisher_id,
      productId: null,
      state: row.closed_reason ?? (row.valid_until <= now ? 'EXPIRED' : row.state),
      grantKind: row.grant_kind,
      firstPartyAuthorized: row.first_party_authorized,
      validFrom: row.valid_from.toISOString(),
      validUntil: row.valid_until.toISOString(),
      closedAt: row.closed_at?.toISOString() ?? null,
      grantedByAccountId: row.granted_by_account_id,
    }))
  }

  async createPublisher(accountId: string, input: {publisherId?: unknown; displayName?: unknown; website?: unknown; organisationId?: unknown}) {
    const publisherId = requiredText(input.publisherId, 120, 'Publisher ID is required').toLowerCase()
    if (!/^[a-z][a-z0-9.-]{2,119}$/.test(publisherId) || publisherId === 'modula') invalid('Invalid or reserved publisher ID')
    const displayName = requiredText(input.displayName, 120, 'Publisher display name is required')
    const website = optionalHttpsUrl(input.website)
    const organisationId = optionalText(input.organisationId, 100) || null
    if (organisationId) await this.requireOrganisationRole(accountId, organisationId, ['OWNER', 'ADMIN'])
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: displayName, website, status: 'pending', trust_level: 'untrustedManifest', created_at: now, updated_at: now, verified_at: null, suspended_at: null, revoked_at: null}).execute()
      await trx.insertInto('greenfield_publisher_owners').values({publisher_owner_id: uuidv7(), publisher_id: publisherId, owner_type: organisationId ? 'ORGANISATION' : 'ACCOUNT', account_id: organisationId ? null : accountId, organisation_id: organisationId, created_at: now}).execute()
      await new AuditRepository(trx).append('developer.publisher.created', {publisherId, organisationId}, {type: 'publisher', id: publisherId})
    })
    return this.db.selectFrom('greenfield_publishers').selectAll().where('publisher_id', '=', publisherId).executeTakeFirstOrThrow()
  }

  async claimNamespace(accountId: string, publisherId: string, rawNamespace: unknown) {
    await this.requirePublisherAccess(accountId, publisherId)
    const namespace = requiredText(rawNamespace, 180, 'Namespace is required').toLowerCase()
    if (!/^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$/.test(namespace)) invalid('Invalid publisher namespace')
    if (namespace === 'digital.modula' || namespace.startsWith('digital.modula.')) forbidden('The digital.modula namespace is first-party only')
    const existing = await this.db.selectFrom('greenfield_publisher_namespaces').selectAll().where('namespace', '=', namespace).executeTakeFirst()
    if (existing) conflict('Namespace is already claimed')
    await this.db.insertInto('greenfield_publisher_namespaces').values({namespace, publisher_id: publisherId, verification_method: 'developerClaim', verification_evidence: {requestedByAccountId: accountId}, verified_at: null, revoked_at: null, created_at: new Date()}).execute()
    return {namespace, publisherId, verified: false}
  }

  async verifyNamespace(operatorAccountId: string, namespace: string) {
    await this.requireAdmin(operatorAccountId)
    const row = await this.db.updateTable('greenfield_publisher_namespaces').set({verification_method: 'operatorReview', verified_at: new Date(), revoked_at: null}).where('namespace', '=', namespace.toLowerCase()).returningAll().executeTakeFirst()
    if (!row) notFound('Namespace claim not found')
    return row
  }

  /**
   * Builder Programme step 2: link an owner to an existing publisher.
   * Admin-only. The `modula` publisher is first-party (migration 009) and
   * `createPublisher` refuses it as reserved, so this endpoint is the only
   * way its owner row comes to exist. Idempotent: re-linking the same owner
   * returns the existing row instead of a duplicate.
   */
  async linkPublisherOwner(operatorAccountId: string, rawPublisherId: string, input: {accountId?: unknown; organisationId?: unknown}): Promise<DeveloperPublisherOwnerDto> {
    await this.requireAdmin(operatorAccountId)
    const publisherId = rawPublisherId.toLowerCase()
    const publisher = await this.db.selectFrom('greenfield_publishers').select('publisher_id').where('publisher_id', '=', publisherId).executeTakeFirst()
    if (!publisher) notFound('Publisher not found')
    const accountId = optionalText(input.accountId, 120) || null
    const organisationId = optionalText(input.organisationId, 100) || null
    if ((accountId === null) === (organisationId === null)) invalid('Exactly one of accountId or organisationId is required')
    if (accountId) {
      const account = await this.db.selectFrom('greenfield_accounts').select('account_id').where('account_id', '=', accountId).executeTakeFirst()
      if (!account) notFound('Owner account not found')
    } else {
      const organisation = await this.db.selectFrom('greenfield_developer_organisations').select('organisation_id').where('organisation_id', '=', organisationId!).executeTakeFirst()
      if (!organisation) notFound('Owner organisation not found')
    }
    const ownerType = accountId ? 'ACCOUNT' as const : 'ORGANISATION' as const
    const now = new Date()
    const row = await this.db.transaction().execute(async trx => {
      const inserted = await trx.insertInto('greenfield_publisher_owners').values({publisher_owner_id: uuidv7(), publisher_id: publisherId, owner_type: ownerType, account_id: accountId, organisation_id: organisationId, created_at: now})
        .onConflict(oc => oc.columns(['publisher_id', 'account_id', 'organisation_id']).doNothing()).returningAll().executeTakeFirst()
      if (inserted) {
        await new AuditRepository(trx).append('developer.publisher.owner.linked', {publisherId, ownerType, accountId, organisationId}, {type: 'publisher', id: publisherId, actorId: operatorAccountId})
        return inserted
      }
      const owners = await trx.selectFrom('greenfield_publisher_owners').selectAll().where('publisher_id', '=', publisherId).execute()
      const existing = owners.find(owner => owner.account_id === accountId && owner.organisation_id === organisationId)
      if (!existing) throw Object.assign(new Error('Publisher owner link failed'), {code: 'SERVER_ERROR'})
      return existing
    })
    return mapPublisherOwner(row)
  }

  async acceptAgreement(accountId: string, agreementId: string, version: string, documentHash: string) {
    const agreement = await this.db.selectFrom('greenfield_developer_agreements').selectAll().where('agreement_id', '=', agreementId).where('version', '=', version).executeTakeFirst()
    if (!agreement || agreement.effective_at > new Date()) notFound('Agreement not found or not effective')
    if (agreement.document_hash !== documentHash.toLowerCase()) conflict('Agreement document hash does not match')
    const acceptedAt = new Date()
    const row = await this.db.insertInto('greenfield_developer_agreement_acceptances').values({acceptance_id: uuidv7(), agreement_id: agreementId, agreement_version: version, accepted_by_account_id: accountId, accepted_at: acceptedAt, document_hash: agreement.document_hash})
      .onConflict(oc => oc.columns(['agreement_id', 'agreement_version', 'accepted_by_account_id']).doNothing()).returningAll().executeTakeFirst()
    return row ?? this.db.selectFrom('greenfield_developer_agreement_acceptances').selectAll().where('agreement_id', '=', agreementId).where('agreement_version', '=', version).where('accepted_by_account_id', '=', accountId).executeTakeFirstOrThrow()
  }

  async enrol(accountId: string) {
    const now = new Date()
    return this.db.insertInto('greenfield_developer_programme_memberships').values({programme_membership_id: uuidv7(), account_id: accountId, organisation_id: null, state: 'PENDING', state_reason: null, started_at: null, ended_at: null, created_at: now, updated_at: now})
      .onConflict(oc => oc.columns(['account_id', 'organisation_id']).doUpdateSet({state: 'PENDING', state_reason: null, ended_at: null, updated_at: now})).returningAll().executeTakeFirstOrThrow()
  }

  async setProgrammeState(operatorAccountId: string, targetAccountId: string, state: DeveloperProgrammeState, reason?: unknown) {
    await this.requireAdmin(operatorAccountId)
    if (!PROGRAMME_STATES.has(state)) invalid('Invalid programme state')
    const now = new Date()
    const updated = await this.db.updateTable('greenfield_developer_programme_memberships').set({state, state_reason: optionalText(reason, 1_000) || null, started_at: state === 'ACTIVE' ? now : undefined, ended_at: ['TERMINATED'].includes(state) ? now : null, updated_at: now}).where('account_id', '=', targetAccountId).returningAll().executeTakeFirst()
    if (!updated) notFound('Programme membership not found')
    return updated
  }

  /**
   * Admin list surface (Builder Programme step 3). All four list methods
   * require an admin handle and share the cursor pagination in
   * transport/pagination.ts (created_at desc, id desc; cursor is
   * `<createdAt ISO>|<id>`). The install-code list (step 6) lives with the
   * code methods below: GET /v1/admin/developer/codes.
   */
  async listProgrammeEnrolments(operatorAccountId: string, input: {state?: unknown; limit?: unknown; cursor?: unknown}): Promise<CursorPage<AdminProgrammeEnrolmentDto>> {
    await this.requireAdmin(operatorAccountId)
    const state = typeof input.state === 'string' && input.state !== '' ? input.state : null
    if (state && !PROGRAMME_STATES.has(state as DeveloperProgrammeState)) invalid('Invalid programme state')
    const limit = parseLimit(input.limit)
    const cursor = parsePageCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_developer_programme_memberships').selectAll()
    if (state) query = query.where('state', '=', state as DeveloperProgrammeState)
    if (cursor) query = query.where(({eb, or, and}) => or([eb('created_at', '<', cursor.createdAt), and([eb('created_at', '=', cursor.createdAt), eb('programme_membership_id', '<', cursor.id)])]))
    const rows = await query.orderBy('created_at', 'desc').orderBy('programme_membership_id', 'desc').limit(limit + 1).execute()
    return toCursorPage(rows.map(mapProgrammeEnrolment), limit, item => `${item.createdAt}|${item.programmeMembershipId}`)
  }

  async listAdminOrganisations(operatorAccountId: string, input: {limit?: unknown; cursor?: unknown}): Promise<CursorPage<AdminOrganisationDto>> {
    await this.requireAdmin(operatorAccountId)
    const limit = parseLimit(input.limit)
    const cursor = parsePageCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_developer_organisations').selectAll()
    if (cursor) query = query.where(({eb, or, and}) => or([eb('created_at', '<', cursor.createdAt), and([eb('created_at', '=', cursor.createdAt), eb('organisation_id', '<', cursor.id)])]))
    const rows = await query.orderBy('created_at', 'desc').orderBy('organisation_id', 'desc').limit(limit + 1).execute()
    const organisationIds = rows.map(row => row.organisation_id)
    const membershipRows = organisationIds.length === 0 ? [] : await this.db.selectFrom('greenfield_developer_organisation_memberships')
      .select(['organisation_id', 'state', 'role']).select(({fn}) => fn.countAll().as('count'))
      .where('organisation_id', 'in', organisationIds).groupBy(['organisation_id', 'state', 'role']).execute()
    const countsByOrganisation = new Map<string, {memberCount: number; invitedMemberCount: number; roles: Set<DeveloperOrganisationRole>}>()
    for (const row of membershipRows) {
      const entry = countsByOrganisation.get(row.organisation_id) ?? {memberCount: 0, invitedMemberCount: 0, roles: new Set<DeveloperOrganisationRole>()}
      const count = Number(row.count)
      if (row.state === 'ACTIVE') { entry.memberCount += count; entry.roles.add(row.role) }
      if (row.state === 'INVITED') entry.invitedMemberCount += count
      countsByOrganisation.set(row.organisation_id, entry)
    }
    return toCursorPage(rows.map(row => mapAdminOrganisation(row, countsByOrganisation.get(row.organisation_id))), limit, item => `${item.createdAt}|${item.organisationId}`)
  }

  async listAdminPublishers(operatorAccountId: string, input: {limit?: unknown; cursor?: unknown}): Promise<CursorPage<AdminPublisherDto>> {
    await this.requireAdmin(operatorAccountId)
    const limit = parseLimit(input.limit)
    const cursor = parsePageCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_publishers').selectAll()
    if (cursor) query = query.where(({eb, or, and}) => or([eb('created_at', '<', cursor.createdAt), and([eb('created_at', '=', cursor.createdAt), eb('publisher_id', '<', cursor.id)])]))
    const rows = await query.orderBy('created_at', 'desc').orderBy('publisher_id', 'desc').limit(limit + 1).execute()
    const publisherIds = rows.map(row => row.publisher_id)
    const [namespaceRows, ownerRows] = publisherIds.length === 0 ? [[], []] : await Promise.all([
      this.db.selectFrom('greenfield_publisher_namespaces').select(['publisher_id', 'namespace', 'verified_at', 'revoked_at']).where('publisher_id', 'in', publisherIds).orderBy('namespace', 'asc').execute(),
      this.db.selectFrom('greenfield_publisher_owners').select(['publisher_id', 'owner_type', 'account_id', 'organisation_id', 'actor_id']).where('publisher_id', 'in', publisherIds).execute(),
    ])
    const namespacesByPublisher = new Map<string, {namespace: string; verified: boolean}[]>()
    for (const row of namespaceRows) {
      const list = namespacesByPublisher.get(row.publisher_id) ?? []
      list.push({namespace: row.namespace, verified: row.verified_at !== null && row.revoked_at === null})
      namespacesByPublisher.set(row.publisher_id, list)
    }
    const ownersByPublisher = new Map<string, {ownerType: 'ACCOUNT' | 'ORGANISATION' | 'IDENTITY'; accountId: string | null; organisationId: string | null; actorId: string | null}[]>()
    for (const row of ownerRows) {
      const list = ownersByPublisher.get(row.publisher_id) ?? []
      list.push({ownerType: row.owner_type, accountId: row.account_id, organisationId: row.organisation_id, actorId: row.actor_id})
      ownersByPublisher.set(row.publisher_id, list)
    }
    return toCursorPage(rows.map(row => mapAdminPublisher(row, namespacesByPublisher.get(row.publisher_id) ?? [], ownersByPublisher.get(row.publisher_id) ?? [])), limit, item => `${item.createdAt}|${item.publisherId}`)
  }

  async listAdminProducts(operatorAccountId: string, input: {visibility?: unknown; state?: unknown; limit?: unknown; cursor?: unknown}): Promise<CursorPage<DeveloperProductDto>> {
    await this.requireAdmin(operatorAccountId)
    const visibility = typeof input.visibility === 'string' && input.visibility !== '' ? input.visibility : null
    if (visibility && !VISIBILITIES.has(visibility as DeveloperProductVisibility)) invalid('Invalid product visibility')
    const state = typeof input.state === 'string' && input.state !== '' ? input.state : null
    if (state && !PRODUCT_STATES.has(state)) invalid('Invalid product state')
    const limit = parseLimit(input.limit)
    const cursor = parsePageCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_developer_products').selectAll()
    if (visibility) query = query.where('visibility', '=', visibility as DeveloperProductVisibility)
    if (state) query = query.where('state', '=', state as 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED')
    if (cursor) query = query.where(({eb, or, and}) => or([eb('created_at', '<', cursor.createdAt), and([eb('created_at', '=', cursor.createdAt), eb('product_id', '<', cursor.id)])]))
    const rows = await query.orderBy('created_at', 'desc').orderBy('product_id', 'desc').limit(limit + 1).execute()
    return toCursorPage(rows.map(mapProduct), limit, item => `${item.createdAt}|${item.productId}`)
  }

  /**
   * Builder Programme step 6: install codes (PLAN.md §2.3). Issue is a
   * product write (the owning account, or an ACTIVE org member with a
   * product-write role); the plaintext code is returned once, at issue —
   * lists never carry it. Defaults: single-use, 30-day expiry; expiry is
   * capped at 90 days; max_uses / max_accounts are capped at 1_000. A
   * release-scoped code (developerReleaseId set) grants only that release.
   */
  async issueInstallCode(accountId: string, productId: string, input: {developerReleaseId?: unknown; maxUses?: unknown; maxAccounts?: unknown; expiresAt?: unknown}): Promise<InstallCodeDto> {
    await this.requireProductAccess(accountId, productId)
    const developerReleaseId = optionalText(input.developerReleaseId, 160) || null
    if (developerReleaseId) {
      const release = await this.db.selectFrom('greenfield_developer_releases').select('developer_release_id').where('developer_release_id', '=', developerReleaseId).where('product_id', '=', productId).executeTakeFirst()
      if (!release) notFound('Developer release not found for this product')
    }
    const maxUses = optionalInt(input.maxUses, 1, 1_000, 'maxUses must be an integer between 1 and 1000') ?? 1
    const maxAccounts = optionalInt(input.maxAccounts, 1, 1_000, 'maxAccounts must be an integer between 1 and 1000')
    const now = new Date()
    const expiresAt = input.expiresAt === undefined || input.expiresAt === null ? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000) : parseFutureDate(input.expiresAt, 'expiresAt must be an ISO date')
    if (expiresAt.getTime() <= now.getTime()) invalid('Install code expiry must be in the future')
    if (expiresAt.getTime() > now.getTime() + 90 * 24 * 60 * 60 * 1_000) invalid('Install code expiry must be within 90 days')
    // A hash collision is near-impossible (12 Crockford chars); retry with
    // a fresh code if one ever lands on the UNIQUE(code_hash) index.
    let row: any = null
    let code = ''
    for (let attempt = 0; attempt < 5 && !row; attempt++) {
      code = generateInstallCode()
      const codeHash = hashInstallCode(normalizeInstallCode(code)!)
      try {
        row = await this.db.transaction().execute(async trx => {
          const inserted = await trx.insertInto('greenfield_developer_install_codes').values({install_code_id: uuidv7(), product_id: productId, developer_release_id: developerReleaseId, code_hash: codeHash, created_by_account_id: accountId, max_uses: maxUses, uses: 0, max_accounts: maxAccounts, expires_at: expiresAt, revoked_at: null, created_at: now, updated_at: now}).returningAll().executeTakeFirstOrThrow()
          await new AuditRepository(trx).append('developer.install-code.issued', {productId, installCodeId: inserted.install_code_id, developerReleaseId, maxUses, maxAccounts, expiresAt: expiresAt.toISOString()}, {type: 'developerProduct', id: productId})
          return inserted
        })
      } catch (error: any) {
        if (String(error?.code) !== '23505') throw error
      }
    }
    if (!row) throw Object.assign(new Error('Install code issue failed'), {code: 'SERVER_ERROR'})
    return mapInstallCode(row, code)
  }

  /**
   * Builder Programme step 6: redeem an install code for the caller's own
   * account. No product access is needed — the redeemer is a tester, not a
   * product member. The code row is locked for the transaction, so
   * concurrent redeems serialise and cannot overshoot max_uses or
   * max_accounts. Re-redeeming the same code by the same account is
   * idempotent: the existing grant is returned and uses is not incremented.
   * A grant survives later revocation or expiry of its code.
   */
  async redeemInstallCode(accountId: string, productId: string, input: {code?: unknown}): Promise<InstallGrantDto> {
    const compact = normalizeInstallCode(input.code)
    if (!compact) invalid('Invalid install code')
    const codeHash = hashInstallCode(compact)
    const codeRow = await this.db.selectFrom('greenfield_developer_install_codes').select(['install_code_id']).where('product_id', '=', productId).where('code_hash', '=', codeHash).executeTakeFirst()
    if (!codeRow) invalid('Invalid install code')
    const now = new Date()
    return this.db.transaction().execute(async trx => {
      const code = await trx.selectFrom('greenfield_developer_install_codes').selectAll().where('install_code_id', '=', codeRow.install_code_id).forUpdate().executeTakeFirstOrThrow()
      // A grant-holder re-redeeming stays idempotent even after the code is
      // revoked or expires: the grant (not the code) is what entitles installs.
      const existing = await trx.selectFrom('greenfield_developer_install_grants').selectAll().where('install_code_id', '=', code.install_code_id).where('account_id', '=', accountId).executeTakeFirst()
      if (existing) return mapInstallGrant(existing, productId, code.developer_release_id)
      if (code.revoked_at) invalid('Install code has been revoked')
      if (code.expires_at <= now) invalid('Install code has expired')
      if (code.uses >= code.max_uses) conflict('Install code use limit reached')
      if (code.max_accounts !== null) {
        const accounts = await trx.selectFrom('greenfield_developer_install_grants').select(({fn}) => fn.count('account_id').distinct().as('count')).where('install_code_id', '=', code.install_code_id).executeTakeFirstOrThrow()
        if (Number(accounts.count) >= code.max_accounts) conflict('Install code account limit reached')
      }
      const grant = await trx.insertInto('greenfield_developer_install_grants').values({grant_id: uuidv7(), install_code_id: code.install_code_id, account_id: accountId, source: 'code', granted_at: now, redeemed_at: now}).returningAll().executeTakeFirstOrThrow()
      await trx.updateTable('greenfield_developer_install_codes').set({uses: code.uses + 1, updated_at: now}).where('install_code_id', '=', code.install_code_id).execute()
      await new AuditRepository(trx).append('developer.install-code.redeemed', {productId, installCodeId: code.install_code_id}, {type: 'developerProduct', id: productId})
      return mapInstallGrant(grant, productId, code.developer_release_id)
    })
  }

  /** Owner-side revocation (DELETE by the product owner). Idempotent: revoking twice returns the same row. */
  async revokeInstallCode(accountId: string, productId: string, codeId: string): Promise<InstallCodeSummaryDto> {
    await this.requireProductAccess(accountId, productId)
    return this.revokeInstallCodeRow(productId, codeId)
  }

  /** Admin-side revocation (POST /v1/admin/developer/codes/:codeId/revoke). */
  async revokeInstallCodeAsAdmin(operatorAccountId: string, codeId: string): Promise<InstallCodeSummaryDto> {
    await this.requireAdmin(operatorAccountId)
    return this.revokeInstallCodeRow(null, codeId)
  }

  private async revokeInstallCodeRow(productId: string | null, codeId: string): Promise<InstallCodeSummaryDto> {
    const now = new Date()
    let update = this.db.updateTable('greenfield_developer_install_codes').set({revoked_at: now, updated_at: now}).where('install_code_id', '=', codeId).where('revoked_at', 'is', null)
    if (productId) update = update.where('product_id', '=', productId)
    const updated = await update.returningAll().executeTakeFirst()
    if (updated) {
      await new AuditRepository(this.db).append('developer.install-code.revoked', {productId: updated.product_id, installCodeId: codeId}, {type: 'developerProduct', id: updated.product_id})
      return mapInstallCodeSummary(updated)
    }
    let select = this.db.selectFrom('greenfield_developer_install_codes').selectAll().where('install_code_id', '=', codeId)
    if (productId) select = select.where('product_id', '=', productId)
    const row = await select.executeTakeFirst()
    if (!row) notFound('Install code not found')
    return mapInstallCodeSummary(row)
  }

  /** Owner-side code list for one product (no plaintext codes, ever). */
  async listProductInstallCodes(accountId: string, productId: string, input: {limit?: unknown; cursor?: unknown}): Promise<CursorPage<InstallCodeSummaryDto>> {
    await this.requireProductAccess(accountId, productId)
    return this.listInstallCodes({productId}, input)
  }

  /** Admin code list (step 6 spec correction): all codes, filterable by product, no plaintext codes. */
  async listAdminInstallCodes(operatorAccountId: string, input: {productId?: unknown; limit?: unknown; cursor?: unknown}): Promise<CursorPage<InstallCodeSummaryDto>> {
    await this.requireAdmin(operatorAccountId)
    const productId = typeof input.productId === 'string' && input.productId !== '' ? input.productId : null
    return this.listInstallCodes({productId}, input)
  }

  private async listInstallCodes(filter: {productId: string | null}, input: {limit?: unknown; cursor?: unknown}): Promise<CursorPage<InstallCodeSummaryDto>> {
    const limit = parseLimit(input.limit)
    const cursor = parsePageCursor(input.cursor)
    let query = this.db.selectFrom('greenfield_developer_install_codes').selectAll()
    if (filter.productId) query = query.where('product_id', '=', filter.productId)
    if (cursor) query = query.where(({eb, or, and}) => or([eb('created_at', '<', cursor.createdAt), and([eb('created_at', '=', cursor.createdAt), eb('install_code_id', '<', cursor.id)])]))
    const rows = await query.orderBy('created_at', 'desc').orderBy('install_code_id', 'desc').limit(limit + 1).execute()
    return toCursorPage(rows.map(mapInstallCodeSummary), limit, item => `${item.createdAt}|${item.installCodeId}`)
  }

  async createProduct(accountId: string, input: {productId?: unknown; publisherId?: unknown; organisationId?: unknown; kind?: unknown; displayName?: unknown; description?: unknown; visibility?: unknown}): Promise<DeveloperProductDto> {
    const productId = requiredText(input.productId, 180, 'Product ID is required').toLowerCase()
    if (!/^[a-z0-9]+([.-][a-z0-9]+)+$/.test(productId)) invalid('Invalid product ID')
    const publisherId = requiredText(input.publisherId, 120, 'Publisher ID is required').toLowerCase()
    await this.requirePublisherAccess(accountId, publisherId)
    const namespaceRows = await this.db.selectFrom('greenfield_publisher_namespaces').selectAll().where('publisher_id', '=', publisherId).where('revoked_at', 'is', null).execute()
    if (!namespaceRows.some(row => productId === row.namespace || productId.startsWith(`${row.namespace}.`))) forbidden('Product ID is outside the publisher namespace')
    const kind = String(input.kind) as DeveloperProductKind
    if (!PRODUCT_KINDS.has(kind)) invalid('Invalid product kind')
    const visibility = String(input.visibility ?? 'PRIVATE') as DeveloperProductVisibility
    if (!VISIBILITIES.has(visibility)) invalid('Invalid product visibility')
    const organisationId = optionalText(input.organisationId, 100) || null
    if (organisationId) await this.requireOrganisationRole(accountId, organisationId, ['OWNER', 'ADMIN', 'DEVELOPER'])
    if (visibility === 'PUBLIC') await this.assertPublicPublishingReady(accountId, publisherId)
    const now = new Date()
    const row = await this.db.insertInto('greenfield_developer_products').values({product_id: productId, publisher_id: publisherId, owner_account_id: organisationId ? null : accountId, owner_organisation_id: organisationId, extension_id: null, kind, display_name: requiredText(input.displayName, 120, 'Product display name is required'), description: optionalText(input.description, 2_000), visibility, state: 'DRAFT', created_at: now, updated_at: now}).returningAll().executeTakeFirstOrThrow()
    return mapProduct(row)
  }

  async listProducts(accountId: string): Promise<DeveloperProductDto[]> {
    const orgs = await this.activeOrganisationIds(accountId)
    let query = this.db.selectFrom('greenfield_developer_products').selectAll().where('owner_account_id', '=', accountId)
    if (orgs.length) query = this.db.selectFrom('greenfield_developer_products').selectAll().where(({eb, or}) => or([eb('owner_account_id', '=', accountId), eb('owner_organisation_id', 'in', orgs)]))
    return (await query.orderBy('created_at', 'desc').execute()).map(mapProduct)
  }

  async productDetail(accountId: string, productId: string) {
    const product = await this.requireProductAccess(accountId, productId)
    const [sources, builds, releases, testGroups, reviews] = await Promise.all([
      this.db.selectFrom('greenfield_developer_source_connections').selectAll().where('product_id', '=', productId).orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_developer_builds').selectAll().where('product_id', '=', productId).orderBy('created_at', 'desc').limit(100).execute(),
      this.db.selectFrom('greenfield_developer_releases').selectAll().where('product_id', '=', productId).orderBy('created_at', 'desc').limit(100).execute(),
      this.db.selectFrom('greenfield_developer_test_groups').selectAll().where('product_id', '=', productId).orderBy('created_at', 'asc').execute(),
      this.db.selectFrom('greenfield_developer_review_submissions').selectAll().where('product_id', '=', productId).orderBy('created_at', 'desc').limit(100).execute(),
    ])
    return {product: mapProduct(product), sources, builds, releases, testGroups, reviews}
  }

  /**
   * Builder Programme step 5: edit a product's listing (title and
   * description — the listing fields the developer domain owns; icon,
   * screenshots and category live in the marketplace projection, not
   * here). Admitted: the owning account, or an ACTIVE org member with
   * OWNER, ADMIN, DEVELOPER or DESIGNER. RELEASE_MANAGER and VIEWER are
   * refused: listing copy is not a release action, and VIEWER is
   * read-only. No state restriction: listing copy changes after launch
   * too. This is the only product write DESIGNER is admitted to.
   */
  async updateProductListing(accountId: string, productId: string, input: {displayName?: unknown; description?: unknown}): Promise<DeveloperProductDto> {
    const product = await this.requireProductAccess(accountId, productId, PRODUCT_LISTING_ROLES)
    const displayName = input.displayName === undefined ? product.display_name : requiredText(input.displayName, 120, 'Product display name is required')
    const description = input.description === undefined ? product.description : optionalText(input.description, 2_000)
    const row = await this.db.updateTable('greenfield_developer_products')
      .set({display_name: displayName, description, updated_at: new Date()})
      .where('product_id', '=', productId)
      .returningAll().executeTakeFirstOrThrow()
    return mapProduct(row)
  }

  async connectSource(accountId: string, productId: string, input: {provider?: unknown; repository?: unknown; repositoryId?: unknown; defaultBranch?: unknown; credentialRef?: unknown}) {
    await this.requireProductAccess(accountId, productId)
    const provider = String(input.provider)
    if (!['github', 'gitlab', 'bitbucket', 'self-hosted-git'].includes(provider)) invalid('Invalid source provider')
    const repository = requiredText(input.repository, 300, 'Repository is required')
    const credentialRef = optionalText(input.credentialRef, 300) || null
    if (credentialRef && !credentialRef.startsWith('secret://developer.')) forbidden('Developer credentials must use a scoped secret handle')
    const now = new Date()
    return this.db.insertInto('greenfield_developer_source_connections').values({source_connection_id: uuidv7(), product_id: productId, provider: provider as any, repository, repository_id: optionalText(input.repositoryId, 200) || null, default_branch: optionalText(input.defaultBranch, 120) || 'main', credential_ref: credentialRef, state: 'ACTIVE', created_by_account_id: accountId, created_at: now, updated_at: now, revoked_at: null}).returningAll().executeTakeFirstOrThrow()
  }

  async registerBuildService(operatorAccountId: string, input: {serviceId?: unknown; displayName?: unknown; publicKeyPem?: unknown; signingKeyId?: unknown; runnerImage?: unknown}) {
    await this.requireAdmin(operatorAccountId)
    const serviceId = requiredText(input.serviceId, 160, 'Service ID is required')
    if (!/^service\.[a-z0-9][a-z0-9.-]+$/.test(serviceId)) invalid('Invalid build service ID')
    const publicKeyPem = requiredText(input.publicKeyPem, 4_096, 'Public key is required')
    try { if (createPublicKey(publicKeyPem).asymmetricKeyType !== 'ed25519') invalid('Build service must use an Ed25519 public key') } catch { invalid('Invalid build service public key') }
    const runnerImage = requiredText(input.runnerImage, 500, 'Runner image is required')
    if (!/@sha256:[0-9a-f]{64}$/.test(runnerImage)) invalid('Runner image must be digest pinned')
    const now = new Date()
    return this.db.insertInto('greenfield_build_service_registrations').values({service_id: serviceId, display_name: requiredText(input.displayName, 120, 'Display name is required'), public_key_pem: publicKeyPem, signing_key_id: requiredText(input.signingKeyId, 200, 'Signing key ID is required'), runner_image: runnerImage, state: 'ACTIVE', registered_by_account_id: operatorAccountId, registered_at: now, updated_at: now, last_health_at: null})
      .onConflict(oc => oc.column('service_id').doUpdateSet({display_name: requiredText(input.displayName, 120, 'Display name is required'), public_key_pem: publicKeyPem, signing_key_id: requiredText(input.signingKeyId, 200, 'Signing key ID is required'), runner_image: runnerImage, state: 'ACTIVE', registered_by_account_id: operatorAccountId, updated_at: now})).returningAll().executeTakeFirstOrThrow()
  }

  async requestBuild(accountId: string, productId: string, input: {sourceConnectionId?: unknown; sourceSha?: unknown; idempotencyKey?: unknown}) {
    await this.requireProductAccess(accountId, productId)
    const sourceConnectionId = requiredText(input.sourceConnectionId, 160, 'Source connection is required')
    const source = await this.db.selectFrom('greenfield_developer_source_connections').selectAll().where('source_connection_id', '=', sourceConnectionId).where('product_id', '=', productId).where('state', '=', 'ACTIVE').executeTakeFirst()
    if (!source) notFound('Active source connection not found')
    let repository: URL
    try { repository = new URL(source.repository) } catch { invalid('Build source must be an approved HTTPS repository URL') }
    if (repository!.protocol !== 'https:' || repository!.username || repository!.password) invalid('Build source must be an approved HTTPS repository URL')
    const sourceSha = requiredText(input.sourceSha, 40, 'Exact source SHA is required').toLowerCase()
    if (!/^[0-9a-f]{40}$/.test(sourceSha)) invalid('Exact 40-character source SHA is required')
    const idempotencyKey = requiredText(input.idempotencyKey, 200, 'Idempotency key is required')
    const now = new Date()
    const inserted = await this.db.insertInto('greenfield_developer_builds').values({build_id: uuidv7(), product_id: productId, source_connection_id: sourceConnectionId, source_sha: sourceSha, state: 'QUEUED', builder_identity: 'service.modula-build', artifact_ref: null, artifact_sha256: null, sbom_ref: null, provenance_ref: null, created_by_account_id: accountId, created_at: now, started_at: null, finished_at: null, request_id: uuidv7(), idempotency_key: idempotencyKey, attempt_count: 0, maximum_attempts: 3, lease_owner: null, lease_expires_at: null, failure_code: null, failure_summary: null, manifest_sha256: null, sbom_sha256: null, licence_inventory_ref: null, provenance_signature: null})
      .onConflict(oc => oc.columns(['product_id', 'idempotency_key']).doNothing()).returningAll().executeTakeFirst()
    return inserted ?? this.db.selectFrom('greenfield_developer_builds').selectAll().where('product_id', '=', productId).where('idempotency_key', '=', idempotencyKey).executeTakeFirstOrThrow()
  }

  async createRelease(accountId: string, productId: string, input: {buildId?: unknown; version?: unknown; channel?: unknown}) {
    await this.requireProductAccess(accountId, productId)
    const buildId = requiredText(input.buildId, 160, 'Build is required')
    const build = await this.db.selectFrom('greenfield_developer_builds').selectAll().where('build_id', '=', buildId).where('product_id', '=', productId).where('state', '=', 'SUCCEEDED').executeTakeFirst()
    if (!build) forbidden('A successful product build is required')
    const provenance = await this.db.selectFrom('greenfield_build_provenance').select('build_id').where('build_id', '=', buildId).where('signature_verified', '=', true).executeTakeFirst()
    if (!provenance) forbidden('Verified build provenance is required')
    const version = requiredText(input.version, 80, 'Release version is required')
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) invalid('Release version must be SemVer')
    const channel = String(input.channel)
    if (!['DEVELOPMENT', 'INTERNAL', 'ALPHA', 'BETA', 'RC', 'STABLE'].includes(channel)) invalid('Invalid release channel')
    const now = new Date()
    return this.db.insertInto('greenfield_developer_releases').values({developer_release_id: uuidv7(), product_id: productId, build_id: buildId, module_release_id: null, version, channel: channel as any, state: 'CANDIDATE', released_at: null, created_at: now, updated_at: now}).returningAll().executeTakeFirstOrThrow()
  }

  async assignReleaseTestGroup(accountId: string, productId: string, releaseId: string, testGroupId: string) {
    await this.requireProductAccess(accountId, productId)
    const [release, group] = await Promise.all([
      this.db.selectFrom('greenfield_developer_releases').select('developer_release_id').where('developer_release_id', '=', releaseId).where('product_id', '=', productId).executeTakeFirst(),
      this.db.selectFrom('greenfield_developer_test_groups').select('test_group_id').where('test_group_id', '=', testGroupId).where('product_id', '=', productId).executeTakeFirst(),
    ])
    if (!release || !group) notFound('Release or test group not found')
    const assigned = await this.db.insertInto('greenfield_developer_release_test_groups').values({developer_release_id: releaseId, test_group_id: testGroupId, assigned_at: new Date()}).onConflict(oc => oc.columns(['developer_release_id', 'test_group_id']).doNothing()).returningAll().executeTakeFirst()
    return assigned ?? {developer_release_id: releaseId, test_group_id: testGroupId}
  }

  async createTestGroup(accountId: string, productId: string, input: {name?: unknown; kind?: unknown}) {
    await this.requireProductAccess(accountId, productId)
    const kind = String(input.kind)
    if (!['OWNER', 'TEAM', 'INTERNAL', 'ALPHA', 'BETA', 'NAMED'].includes(kind)) invalid('Invalid test group kind')
    const now = new Date()
    return this.db.insertInto('greenfield_developer_test_groups').values({test_group_id: uuidv7(), product_id: productId, name: requiredText(input.name, 120, 'Test group name is required'), kind: kind as any, created_by_account_id: accountId, created_at: now, updated_at: now}).returningAll().executeTakeFirstOrThrow()
  }

  async submitReview(accountId: string, productId: string, input: {developerReleaseId?: unknown; checks?: unknown}) {
    const product = await this.requireProductAccess(accountId, productId)
    await this.assertPublicPublishingReady(accountId, product.publisher_id)
    const releaseId = requiredText(input.developerReleaseId, 120, 'Developer release is required')
    const release = await this.db.selectFrom('greenfield_developer_releases').selectAll().where('developer_release_id', '=', releaseId).where('product_id', '=', productId).executeTakeFirst()
    if (!release || release.state !== 'CANDIDATE') forbidden('Candidate developer release not found')
    const now = new Date()
    return this.db.transaction().execute(async trx => {
      const review = await trx.insertInto('greenfield_developer_review_submissions').values({review_submission_id: uuidv7(), product_id: productId, developer_release_id: releaseId, state: 'SUBMITTED', checks: objectValue(input.checks), submitted_by_account_id: accountId, reviewer_account_id: null, decision_reason: null, submitted_at: now, decided_at: null, created_at: now, updated_at: now}).returningAll().executeTakeFirstOrThrow()
      const kinds = ['manifest', 'permissions', 'network', 'backend', 'storage', 'dependencies', 'provenance', 'licence', 'security', 'compatibility', 'export-delete'] as const
      await trx.insertInto('greenfield_release_review_checks').values(kinds.map(kind => ({review_check_id: uuidv7(), review_submission_id: review.review_submission_id, check_kind: kind, state: 'PENDING' as const, evidence_ref: null, failure_code: null, checked_at: null, created_at: now, updated_at: now}))).execute()
      return review
    })
  }

  private async requireProductAccess(accountId: string, productId: string, roles: readonly string[] = PRODUCT_WRITE_ROLES) {
    const product = await this.db.selectFrom('greenfield_developer_products').selectAll().where('product_id', '=', productId).executeTakeFirst()
    if (!product) notFound('Product not found')
    if (product.owner_account_id === accountId) return product
    if (product.owner_organisation_id) {
      await this.requireOrganisationRole(accountId, product.owner_organisation_id, roles)
      return product
    }
    forbidden('Product access denied')
  }

  /** Publisher authority: an owner account, or an ACTIVE org member with OWNER, ADMIN, DEVELOPER or RELEASE_MANAGER. Admin handles are not consulted. DESIGNER is deliberately excluded — see requirePublisherListingAccess. */
  async requirePublisherAccess(accountId: string, publisherId: string, roles: readonly string[] = PUBLISHER_ACCESS_ROLES) {
    const owners = await this.db.selectFrom('greenfield_publisher_owners').selectAll().where('publisher_id', '=', publisherId).execute()
    if (owners.some(owner => owner.account_id === accountId)) return
    for (const owner of owners) {
      if (!owner.organisation_id) continue
      const membership = await this.db.selectFrom('greenfield_developer_organisation_memberships').select(['role', 'state'])
        .where('organisation_id', '=', owner.organisation_id).where('account_id', '=', accountId).executeTakeFirst()
      if (membership?.state === 'ACTIVE' && roles.includes(membership.role)) return
    }
    forbidden('Publisher access denied')
  }

  /**
   * Listing/draft authority on a publisher: publisher access plus
   * DESIGNER. Drafting a release note or editing a listing is not
   * publishing — a release note still needs admin approval before it can
   * be scheduled or sent, and this check never grants namespace, product,
   * build, release or signing access.
   */
  async requirePublisherListingAccess(accountId: string, publisherId: string) {
    return this.requirePublisherAccess(accountId, publisherId, PUBLISHER_LISTING_ACCESS_ROLES)
  }

  private async requireOrganisationRole(accountId: string, organisationId: string, roles: readonly string[]) {
    const membership = await this.db.selectFrom('greenfield_developer_organisation_memberships').selectAll().where('organisation_id', '=', organisationId).where('account_id', '=', accountId).where('state', '=', 'ACTIVE').executeTakeFirst()
    if (!membership || !roles.includes(membership.role)) forbidden('Organisation access denied')
  }

  private async activeOrganisationIds(accountId: string) {
    return (await this.db.selectFrom('greenfield_developer_organisation_memberships').select('organisation_id').where('account_id', '=', accountId).where('state', '=', 'ACTIVE').execute()).map(row => row.organisation_id)
  }

  private async assertPublicPublishingReady(accountId: string, publisherId: string) {
    const [publisher, programme] = await Promise.all([
      this.db.selectFrom('greenfield_publishers').select('status').where('publisher_id', '=', publisherId).executeTakeFirst(),
      this.db.selectFrom('greenfield_developer_programme_memberships').select('state').where('account_id', '=', accountId).executeTakeFirst(),
    ])
    if (publisher?.status !== 'verified') forbidden('Verified publisher required')
    if (programme?.state !== 'ACTIVE') forbidden('Active Developer Programme membership required')
  }

  private async requireAdmin(accountId: string) {
    const account = await this.db.selectFrom('greenfield_accounts').select('primary_handle').where('account_id', '=', accountId).executeTakeFirst()
    if (!account || !this.config.adminHandles.includes(account.primary_handle.toLowerCase())) forbidden('Developer programme administration required')
  }
}

/** Builder Programme step 6: the plaintext code is returned only at issue; lists use the summary (no code field). */
function mapInstallCode(row: any, code: string): InstallCodeDto {
  return {installCodeId: row.install_code_id, productId: row.product_id, developerReleaseId: row.developer_release_id, code, maxUses: row.max_uses, uses: row.uses, maxAccounts: row.max_accounts, expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null, createdByAccountId: row.created_by_account_id, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
function installCodeStatus(row: any): InstallCodeSummaryDto['status'] {
  if (row.revoked_at) return 'revoked'
  if (row.expires_at <= new Date()) return 'expired'
  if (row.uses >= row.max_uses) return 'exhausted'
  return 'active'
}
function mapInstallCodeSummary(row: any): InstallCodeSummaryDto {
  return {installCodeId: row.install_code_id, productId: row.product_id, developerReleaseId: row.developer_release_id, status: installCodeStatus(row), maxUses: row.max_uses, uses: row.uses, maxAccounts: row.max_accounts, expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null, createdByAccountId: row.created_by_account_id, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
function mapInstallGrant(row: any, productId: string, developerReleaseId: string | null): InstallGrantDto {
  return {grantId: row.grant_id, installCodeId: row.install_code_id, productId, developerReleaseId, accountId: row.account_id, source: row.source, grantedAt: row.granted_at.toISOString(), redeemedAt: row.redeemed_at.toISOString()}
}
function mapProduct(row: any): DeveloperProductDto {
  return {productId: row.product_id, publisherId: row.publisher_id, ownerAccountId: row.owner_account_id, ownerOrganisationId: row.owner_organisation_id, kind: row.kind, displayName: row.display_name, description: row.description, visibility: row.visibility, state: row.state, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
function mapProgrammeEnrolment(row: any): AdminProgrammeEnrolmentDto {
  return {programmeMembershipId: row.programme_membership_id, accountId: row.account_id, organisationId: row.organisation_id, state: row.state, stateReason: row.state_reason, startedAt: row.started_at ? row.started_at.toISOString() : null, endedAt: row.ended_at ? row.ended_at.toISOString() : null, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
function mapAdminOrganisation(row: any, counts?: {memberCount: number; invitedMemberCount: number; roles: Set<DeveloperOrganisationRole>}): AdminOrganisationDto {
  return {organisationId: row.organisation_id, slug: row.slug, displayName: row.display_name, status: row.status, createdByAccountId: row.created_by_account_id, memberCount: counts?.memberCount ?? 0, invitedMemberCount: counts?.invitedMemberCount ?? 0, roles: [...(counts?.roles ?? [])].sort(), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
function mapPublisherOwner(row: any): DeveloperPublisherOwnerDto {
  return {publisherOwnerId: row.publisher_owner_id, publisherId: row.publisher_id, ownerType: row.owner_type, accountId: row.account_id, organisationId: row.organisation_id, actorId: row.actor_id, createdAt: row.created_at.toISOString()}
}
function mapAdminPublisher(row: any, namespaces: {namespace: string; verified: boolean}[], owners: {ownerType: 'ACCOUNT' | 'ORGANISATION' | 'IDENTITY'; accountId: string | null; organisationId: string | null; actorId?: string | null}[]): AdminPublisherDto {
  return {publisherId: row.publisher_id, displayName: row.display_name, website: row.website, status: row.status, trustLevel: row.trust_level, verifiedAt: row.verified_at ? row.verified_at.toISOString() : null, suspendedAt: row.suspended_at ? row.suspended_at.toISOString() : null, revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null, namespaces, owners, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()}
}
/** Cursor for the admin lists: `<createdAt ISO>|<id>`, matching the (created_at desc, id desc) order. */
function parsePageCursor(raw: unknown): {createdAt: Date; id: string} | null {
  const cursor = decodeCursor(raw)
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  if (separator <= 0 || separator === cursor.length - 1) invalid('Invalid page cursor')
  const createdAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (Number.isNaN(createdAt.getTime()) || !id) invalid('Invalid page cursor')
  return {createdAt, id}
}
function requiredText(value: unknown, max: number, message: string) { const text = typeof value === 'string' ? value.trim() : ''; if (!text || text.length > max) invalid(message); return text }
function optionalInt(value: unknown, min: number, max: number, message: string): number | null { if (value === undefined || value === null || value === '') return null; const parsed = typeof value === 'number' ? value : Number(value); if (!Number.isInteger(parsed) || parsed < min || parsed > max) invalid(message); return parsed }
function parseFutureDate(value: unknown, message: string): Date { const date = new Date(String(value)); if (Number.isNaN(date.getTime())) invalid(message); return date }
function optionalText(value: unknown, max: number) { const text = typeof value === 'string' ? value.trim() : ''; if (text.length > max) invalid('Text value is too long'); return text }
function optionalHttpsUrl(value: unknown) { const text = optionalText(value, 2_048); if (!text) return null; let url: URL; try { url = new URL(text) } catch { invalid('Invalid HTTPS URL') } if (url!.protocol !== 'https:' || url!.username || url!.password) invalid('Invalid HTTPS URL'); return url!.toString() }
function objectValue(value: unknown) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {} }
function invalid(message: string): never { throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'}) }
function forbidden(message: string): never { throw Object.assign(new Error(message), {code: 'FORBIDDEN'}) }
function conflict(message: string): never { throw Object.assign(new Error(message), {code: 'CONFLICT'}) }
function notFound(message: string): never { throw Object.assign(new Error(message), {code: 'NOT_FOUND'}) }
