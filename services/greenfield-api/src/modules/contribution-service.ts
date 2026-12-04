import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from './module-errors.js'

export type ContributionFilters = {
  surface?: string
  moduleId?: string
  platform?: string
  accountState?: string
  route?: string
  enabledOnly?: boolean
}

type ContributionManifest = {
  enabledByDefault?: boolean
}

function enabledByDefaultOf(manifest: unknown): boolean {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return true
  const value = (manifest as ContributionManifest).enabledByDefault
  return typeof value === 'boolean' ? value : true
}

export class GreenfieldModuleContributionService {
  constructor(
    private readonly db: ModulaDb,
    private readonly _config: AppConfig,
  ) {}

  async list(accountId: string, filters: ContributionFilters = {}) {
    const rows = await this.db
      .selectFrom('greenfield_module_contributions')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_contributions.release_id')
      .innerJoin('greenfield_extension_installations', 'greenfield_extension_installations.extension_version_id', 'greenfield_module_releases.extension_version_id')
      .leftJoin('greenfield_module_contribution_states as contribution_state', join =>
        join
          .onRef('contribution_state.account_id', '=', 'greenfield_extension_installations.account_id')
          .onRef('contribution_state.module_id', '=', 'greenfield_module_contributions.module_id')
          .onRef('contribution_state.contribution_key', '=', 'greenfield_module_contributions.contribution_key'),
      )
      .select([
        'greenfield_module_contributions.contribution_id',
        'greenfield_module_contributions.module_id',
        'greenfield_module_contributions.contribution_type',
        'greenfield_module_contributions.contribution_key',
        'greenfield_module_contributions.manifest',
        'greenfield_module_contributions.execution_required',
        'greenfield_module_contributions.registration_status',
        'greenfield_module_releases.version',
        'greenfield_extension_installations.status',
        'contribution_state.enabled as state_enabled',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_releases.release_state', '=', 'published')
      .where('greenfield_module_contributions.registration_status', '!=', 'quarantined')
      .$if(Boolean(filters.moduleId), qb => qb.where('greenfield_module_contributions.module_id', '=', filters.moduleId!))
      .$if(Boolean(filters.enabledOnly), qb => qb.where('greenfield_extension_installations.status', '=', 'enabled'))
      .orderBy('greenfield_module_contributions.contribution_key')
      .execute()
    return rows
      .map(row => {
        const moduleAvailable = !row.execution_required || row.status === 'enabled'
        const enabledByDefault = enabledByDefaultOf(row.manifest)
        // Per-account toggle (D6) is the source of truth for a tab's on/off
        // state; without a stored preference the manifest default applies.
        const enabled = row.state_enabled ?? enabledByDefault
        const available = moduleAvailable && enabled
        return {
          moduleId: row.module_id,
          version: row.version,
          type: row.contribution_type,
          id: row.contribution_key,
          manifest: row.manifest,
          available,
          disabledReason: !moduleAvailable ? 'MODULE_NOT_ENABLED' : !enabled ? 'CONTRIBUTION_DISABLED' : null,
          installationStatus: row.status,
          registrationStatus: row.registration_status,
          enabledByDefault,
          enabled,
        }
      })
      .filter(row => (filters.enabledOnly ? row.available : true))
      .filter(row => (filters.surface ? JSON.stringify(row.manifest).includes(filters.surface) : true))
      .filter(row => (filters.route ? JSON.stringify(row.manifest).includes(filters.route) : true))
  }

  // Per-account, per-contribution toggle (D6, S3). The preference is keyed
  // by (account, module, contribution key) — not by release — so it survives
  // module updates. `registration_status` stays the release-level lifecycle
  // (declared/registered/quarantined/...); this toggle is the user's on/off
  // switch for one contribution and never touches other accounts.
  async setEnabled(accountId: string, moduleId: string, contributionKey: string, enabled: boolean) {
    const resolved = await this.db
      .selectFrom('greenfield_module_contributions')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_contributions.release_id')
      .innerJoin('greenfield_extension_installations', 'greenfield_extension_installations.extension_version_id', 'greenfield_module_releases.extension_version_id')
      .select([
        'greenfield_module_contributions.contribution_id',
        'greenfield_module_contributions.contribution_type',
        'greenfield_module_contributions.registration_status',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_contributions.module_id', '=', moduleId)
      .where('greenfield_module_contributions.contribution_key', '=', contributionKey)
      .where('greenfield_module_releases.release_state', '=', 'published')
      .where('greenfield_module_contributions.registration_status', '!=', 'quarantined')
      .where('greenfield_module_contributions.registration_status', '!=', 'revoked')
      .executeTakeFirst()
    if (!resolved) throw moduleError('NOT_FOUND', 'Contribution not found for this account')
    const now = new Date()
    await this.db
      .insertInto('greenfield_module_contribution_states')
      .values({account_id: accountId, module_id: moduleId, contribution_key: contributionKey, enabled, created_at: now, updated_at: now})
      .onConflict(oc => oc.columns(['account_id', 'module_id', 'contribution_key']).doUpdateSet({enabled, updated_at: now}))
      .execute()
    return {
      moduleId,
      contributionKey,
      contributionId: resolved.contribution_id,
      contributionType: resolved.contribution_type,
      registrationStatus: resolved.registration_status,
      enabled,
    }
  }
}
