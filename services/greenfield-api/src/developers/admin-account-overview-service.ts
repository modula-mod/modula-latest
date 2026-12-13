import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AuditRepository} from '../domains/audit/repository.js'
import {moduleError} from '../modules/module-errors.js'

/** A bounded, step-up-only operator inventory. It never returns credentials, email, configuration or module data. */
export class AdminAccountOverviewService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async byHandle(operatorAccountId: string, rawHandle: unknown) {
    const operator = await this.db.selectFrom('greenfield_accounts')
      .select(['primary_handle', 'status']).where('account_id', '=', operatorAccountId).executeTakeFirst()
    if (operator?.status !== 'active' || operator.primary_handle.toLowerCase() !== 'modula.digital'
      || !this.config.adminHandles.includes('modula.digital')) {
      throw moduleError('FORBIDDEN', 'Account access inventory requires an active operator')
    }
    const handle = typeof rawHandle === 'string' ? rawHandle.trim().replace(/^@/, '').toLowerCase() : ''
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(handle)) {
      throw moduleError('VALIDATION_FAILED', 'Enter one exact account handle')
    }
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
