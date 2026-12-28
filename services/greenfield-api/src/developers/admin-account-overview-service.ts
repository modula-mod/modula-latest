import {z} from 'zod'
import {readRecoveryStatus} from '../publisher/recovery-status.js'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {moduleError} from '../modules/module-errors.js'

const exactHandle = z.string().trim().transform(value => value.replace(/^@/, '').toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/))
const profileAssignment = z.object({
  handle: exactHandle,
  displayName: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/),
  reason: z.string().trim().min(8).max(500).refine(value => !/PRIVATE KEY/i.test(value)),
}).strict()

/** Step-up-only operator actions. Never return credentials, email, configuration or module data. */
export class AdminAccountOverviewService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  private async requireFounder(operatorId: string, db: ModulaDb = this.db) {
    if (operatorId !== this.config.releaseApproverFounderAccountId || !this.config.adminHandles.includes('modula.digital')) {
      throw moduleError('FORBIDDEN', 'This action requires the configured founder account')
    }
    const operator = await db.selectFrom('greenfield_accounts').select('account_id')
      .where('account_id', '=', operatorId).where('status', '=', 'active')
      .where('primary_handle', '=', 'modula.digital').executeTakeFirst()
    if (!operator) throw moduleError('FORBIDDEN', 'This action requires an active operator')
  }

  async signingRecovery(operatorId: string, requestId: string) {
    await this.requireFounder(operatorId)
    const result = await readRecoveryStatus()
    await new AuditRepository(this.db).append('admin.signing.recovery_status_viewed', {},
      {type: 'signingRecovery', id: 'runner', actorId: operatorId}, {accountId: operatorId, requestId})
    return result
  }

  async createProfile(operatorId: string, targetId: string, body: unknown, requestId: string) {
    return this.db.transaction().execute(async trx => {
      await this.requireFounder(operatorId, trx)
      if (operatorId === targetId) throw moduleError('FORBIDDEN', 'Create your own profile in My publishing')
      const input = profileAssignment.safeParse(body)
      if (!input.success) throw moduleError('VALIDATION_FAILED', 'Provide the exact handle, display name and an 8–500 character audit reason')
      const {handle, displayName, reason} = input.data
      // Bind the action to the account that was looked up, even if a handle moves.
      const target = await trx.selectFrom('greenfield_accounts').select(['primary_handle', 'status'])
        .where('account_id', '=', targetId).forShare().executeTakeFirst()
      if (!target || target.status !== 'active' || target.primary_handle !== handle) {
        throw moduleError('CONFLICT', 'The account changed or is inactive. Look up the handle again.')
      }
      const now = new Date()
      const created = await trx.insertInto('greenfield_developer_profiles').values({
        account_id: targetId, display_name: displayName, biography: '', website: null,
        status: 'ACTIVE', created_at: now, updated_at: now,
      }).onConflict(oc => oc.column('account_id').doNothing()).returning('account_id').executeTakeFirst()
      if (!created) throw moduleError('CONFLICT', 'A developer profile already exists. Refresh the account.')
      await new AuditRepository(trx).append('admin.developer.profile.created', {reason, handle},
        {type: 'developerProfile', id: targetId, actorId: operatorId}, {accountId: operatorId, requestId})
      return {accountId: targetId, displayName, status: 'ACTIVE', createdAt: now.toISOString()}
    })
  }

  async byHandle(operatorAccountId: string, rawHandle: unknown) {
    await this.requireFounder(operatorAccountId)
    const parsed = exactHandle.safeParse(rawHandle)
    if (!parsed.success) throw moduleError('VALIDATION_FAILED', 'Enter one exact account handle')
    const handle = parsed.data
    const account = await this.db.selectFrom('greenfield_accounts')
      .select(['account_id', 'primary_handle', 'status']).where('primary_handle', '=', handle).executeTakeFirst()
    if (!account || account.status === 'deleted') throw moduleError('NOT_FOUND', 'Account handle not found')

    const accountId = account.account_id
    const [profile, programme, organisations, directOwners, grants, directProducts, installed, modulePermissions, entitlements, strongMethod] = await Promise.all([
      this.db.selectFrom('greenfield_developer_profiles').select(['display_name', 'status'])
        .where('account_id', '=', accountId).executeTakeFirst(),
      this.db.selectFrom('greenfield_developer_programme_memberships').select(['state', 'state_reason', 'started_at'])
        .where('account_id', '=', accountId).where('organisation_id', 'is', null).executeTakeFirst(),
      this.db.selectFrom('greenfield_developer_organisation_memberships as m')
        .innerJoin('greenfield_developer_organisations as o', 'o.organisation_id', 'm.organisation_id')
        .select(['m.organisation_id', 'o.display_name', 'm.role', 'm.state'])
        .where('m.account_id', '=', accountId).where('m.state', '!=', 'REMOVED').orderBy('o.display_name').limit(200).execute(),
      this.db.selectFrom('greenfield_publisher_owners').select(['publisher_id', 'owner_type', 'organisation_id'])
        .where('account_id', '=', accountId).orderBy('publisher_id').limit(200).execute(),
      this.db.selectFrom('greenfield_publisher_signing_grants')
        .select(['grant_id', 'publisher_id', 'state', 'first_party_authorized', 'grant_kind', 'valid_from', 'valid_until', 'closed_at', 'granted_by_account_id'])
        .where('account_id', '=', accountId).orderBy('created_at', 'desc').limit(201).execute(),
      this.db.selectFrom('greenfield_developer_products')
        .select(['product_id', 'publisher_id', 'kind', 'display_name', 'state', 'owner_organisation_id'])
        .where('owner_account_id', '=', accountId).orderBy('created_at', 'desc').limit(201).execute(),
      this.db.selectFrom('greenfield_extension_installations as i')
        .innerJoin('greenfield_module_releases as r', 'r.extension_version_id', 'i.extension_version_id')
        .select(['i.installation_id', 'i.status', 'r.module_id', 'r.version', 'r.product_kind'])
        .where('i.account_id', '=', accountId).orderBy('i.created_at', 'desc').limit(201).execute(),
      this.db.selectFrom('greenfield_module_permission_states')
        .select(['module_id', 'permission', 'state', 'required', 'policy_mode'])
        .where('account_id', '=', accountId).orderBy('updated_at', 'desc').limit(201).execute(),
      this.db.selectFrom('greenfield_entitlements')
        .select(['entitlement_id', 'product_id', 'offer_id', 'state', 'source', 'expires_at'])
        .where('owner_account_id', '=', accountId).orderBy('created_at', 'desc').limit(201).execute(),
      this.db.selectFrom('greenfield_authentication_methods').select('method_id')
        .where('account_id', '=', accountId).where('state', '=', 'active')
        .where('method_type', 'in', ['passkey', 'totp']).executeTakeFirst(),
    ])
    const activeOrganisationIds = organisations.filter(row => row.state === 'ACTIVE').map(row => row.organisation_id)
    const [organisationOwners, organisationProducts, capabilities] = await Promise.all([
      activeOrganisationIds.length ? this.db.selectFrom('greenfield_publisher_owners')
        .select(['publisher_id', 'owner_type', 'organisation_id'])
        .where('organisation_id', 'in', activeOrganisationIds).orderBy('publisher_id').limit(200).execute() : Promise.resolve([]),
      activeOrganisationIds.length ? this.db.selectFrom('greenfield_developer_products')
        .select(['product_id', 'publisher_id', 'kind', 'display_name', 'state', 'owner_organisation_id'])
        .where('owner_organisation_id', 'in', activeOrganisationIds).orderBy('created_at', 'desc').limit(201).execute() : Promise.resolve([]),
      entitlements.length ? this.db.selectFrom('greenfield_entitlement_capabilities')
        .select(['entitlement_id', 'capability']).where('entitlement_id', 'in', entitlements.map(row => row.entitlement_id)).execute() : Promise.resolve([]),
    ])
    await new AuditRepository(this.db).append('admin.developer.account.access_viewed', {},
      {type: 'account', id: accountId, actorId: operatorAccountId}, {accountId: operatorAccountId})
    const now = new Date()
    const allProducts = [...directProducts, ...organisationProducts]
    return {
      account: {accountId, handle: account.primary_handle, status: account.status, strongAuthenticationAvailable: Boolean(strongMethod)},
      profile: profile ? {displayName: profile.display_name, status: profile.status} : null,
      programme: programme ? {state: programme.state, reason: programme.state_reason, startedAt: programme.started_at?.toISOString() ?? null} : null,
      organisations: organisations.map(row => ({organisationId: row.organisation_id, displayName: row.display_name, role: row.role, state: row.state})),
      publisherOwnership: [...directOwners, ...organisationOwners].map(row => ({publisherId: row.publisher_id, ownerType: row.owner_type, organisationId: row.organisation_id})),
      signingGrants: grants.slice(0, 200).map(row => ({grantId: row.grant_id, publisherId: row.publisher_id,
        state: row.closed_at ? 'CLOSED' : row.valid_until <= now ? 'EXPIRED' : row.state,
        firstPartyAuthorized: row.first_party_authorized, kind: row.grant_kind,
        validFrom: row.valid_from.toISOString(), validUntil: row.valid_until.toISOString(),
        grantedByAccountId: row.granted_by_account_id})),
      products: allProducts.slice(0, 200).map(row => ({productId: row.product_id, publisherId: row.publisher_id,
        kind: row.kind, displayName: row.display_name, state: row.state, ownerOrganisationId: row.owner_organisation_id})),
      installedModules: installed.slice(0, 200).map(row => ({installationId: row.installation_id, moduleId: row.module_id,
        version: row.version, kind: row.product_kind, status: row.status})),
      modulePermissions: modulePermissions.slice(0, 200).map(row => ({moduleId: row.module_id, permission: row.permission,
        state: row.state, required: row.required, policyMode: row.policy_mode})),
      entitlements: entitlements.slice(0, 200).map(row => ({entitlementId: row.entitlement_id, productId: row.product_id,
        offerId: row.offer_id, state: row.state, source: row.source, expiresAt: row.expires_at?.toISOString() ?? null,
        capabilities: capabilities.filter(capability => capability.entitlement_id === row.entitlement_id).map(capability => capability.capability)})),
      truncated: {signingGrants: grants.length > 200, products: allProducts.length > 200,
        installedModules: installed.length > 200, modulePermissions: modulePermissions.length > 200, entitlements: entitlements.length > 200},
    }
  }
}
