import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'

type DeveloperProductLink = {
  product_id: string
  publisher_id: string
  owner_account_id: string | null
  owner_organisation_id: string | null
  visibility: 'PRIVATE' | 'INTERNAL' | 'UNLISTED' | 'BETA' | 'PUBLIC'
}

type DeveloperReleaseLink = {
  developer_release_id: string
  product_id: string
}

/**
 * Builder Programme step 6: the install-time entitlement check (PLAN.md
 * §2.3). The module→product link is greenfield_developer_releases
 * .module_release_id → greenfield_module_releases.release_id; a module
 * with no linked developer product stays unrestricted, and product_id is
 * never matched against the module id.
 *
 * Visibility semantics enforced here:
 * - PUBLIC / UNLISTED: anyone (subject to trust, as before).
 * - PRIVATE / INTERNAL: the owner path only (v1: the same rule for both).
 * - BETA: the owner path, plus holders of a valid install grant.
 *
 * The owner path is the owning account, an ACTIVE member of the product's
 * owning organisation, or an ACTIVE member of an organisation that owns
 * the product's publisher — any ACTIVE role, including VIEWER: installing
 * the team's own module is not a write. A grant survives code revocation
 * and expiry (revocation stops new redemptions; it does not uninstall
 * anyone), so the grant check reads the grant row only. A release-scoped
 * code grants only its own developer release.
 */
export class DeveloperInstallEntitlementService {
  constructor(private readonly db: ModulaDb) {}

  async assertInstallEntitled(accountId: string, moduleReleaseId: string): Promise<void> {
    const release: DeveloperReleaseLink | undefined = await this.db.selectFrom('greenfield_developer_releases')
      .select(['developer_release_id', 'product_id'])
      .where('module_release_id', '=', moduleReleaseId)
      .executeTakeFirst()
    if (!release) return
    const product: DeveloperProductLink | undefined = await this.db.selectFrom('greenfield_developer_products')
      .select(['product_id', 'publisher_id', 'owner_account_id', 'owner_organisation_id', 'visibility'])
      .where('product_id', '=', release.product_id)
      .executeTakeFirst()
    // A linked release without its product is inconsistent data (the FK
    // cascade-deletes releases with their product); fail closed.
    if (!product) throw moduleError('INSTALL_NOT_ENTITLED', 'An install code is required to install this module')
    if (product.visibility === 'PUBLIC' || product.visibility === 'UNLISTED') return
    if (await this.isOwnerPath(accountId, product)) return
    if (product.visibility === 'BETA' && await this.hasGrant(accountId, release)) return
    throw moduleError('INSTALL_NOT_ENTITLED', 'An install code is required to install this module')
  }

  private async isOwnerPath(accountId: string, product: DeveloperProductLink): Promise<boolean> {
    if (product.owner_account_id === accountId) return true
    if (product.owner_organisation_id && await this.isActiveOrganisationMember(accountId, product.owner_organisation_id)) return true
    const owners = await this.db.selectFrom('greenfield_publisher_owners')
      .select(['owner_type', 'account_id', 'organisation_id'])
      .where('publisher_id', '=', product.publisher_id)
      .execute()
    if (owners.some(owner => owner.account_id === accountId)) return true
    for (const owner of owners) {
      if (!owner.organisation_id) continue
      if (await this.isActiveOrganisationMember(accountId, owner.organisation_id)) return true
    }
    return false
  }

  private async isActiveOrganisationMember(accountId: string, organisationId: string): Promise<boolean> {
    const membership = await this.db.selectFrom('greenfield_developer_organisation_memberships')
      .select('membership_id')
      .where('organisation_id', '=', organisationId)
      .where('account_id', '=', accountId)
      .where('state', '=', 'ACTIVE')
      .executeTakeFirst()
    return Boolean(membership)
  }

  private async hasGrant(accountId: string, release: DeveloperReleaseLink): Promise<boolean> {
    const grant = await this.db.selectFrom('greenfield_developer_install_grants as g')
      .innerJoin('greenfield_developer_install_codes as c', 'c.install_code_id', 'g.install_code_id')
      .select('g.grant_id')
      .where('g.account_id', '=', accountId)
      .where('c.product_id', '=', release.product_id)
      .where(({eb, or}) => or([eb('c.developer_release_id', 'is', null), eb('c.developer_release_id', '=', release.developer_release_id)]))
      .executeTakeFirst()
    return Boolean(grant)
  }
}
