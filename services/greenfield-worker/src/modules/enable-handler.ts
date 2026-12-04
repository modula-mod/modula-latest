import type {WorkerConfig} from '../config.js'
import type {ModulaWorkerDb} from '../database.js'
import {registerModuleContributions} from './contribution-registration-handler.js'
import {permanentModuleJob} from './module-job-errors.js'
import {projectStandard2Runtime} from './standard2-runtime-registration.js'
import {projectExtensionLifecycle} from './extension-fabric-projection.js'
import {cascadeHostLifecycle} from './plugin-host-cascade.js'
import {assertTrustedModuleRelease} from './release-trust-guard.js'
import {assertPermissionReviewPresent} from './permission-review-guard.js'

export async function handleModuleEnable(db: ModulaWorkerDb, config: WorkerConfig, payload: unknown): Promise<void> {
  const p = payload as any
  if (!p.installationId || !p.moduleId || !p.accountId) throw permanentModuleJob('VALIDATION_FAILED', 'Invalid module.enable payload')
  const release = await db
    .selectFrom('greenfield_module_releases')
    .innerJoin('greenfield_extension_installations', 'greenfield_extension_installations.extension_version_id', 'greenfield_module_releases.extension_version_id')
    .selectAll('greenfield_module_releases')
    .where('greenfield_extension_installations.installation_id', '=', p.installationId)
    .executeTakeFirst()
  if (!release || release.release_state !== 'published') throw permanentModuleJob('VALIDATION_FAILED', 'Cannot enable unavailable module release')
  await assertTrustedModuleRelease(db, config, release)
  const review = await db.selectFrom('greenfield_module_permission_reviews')
    .select('review_id')
    .where('installation_id', '=', p.installationId)
    .where('release_id', '=', release.release_id)
    .where('account_id', '=', p.accountId)
    .executeTakeFirst()
  assertPermissionReviewPresent(review)
  if (release.trust_level !== 'firstParty' && !config.moduleCommunityExecutionEnabled) {
    throw permanentModuleJob('VALIDATION_FAILED', 'Community executable module contributions are disabled')
  }
  await db.transaction().execute(async trx => {
    const current = await trx.selectFrom('greenfield_extension_installations')
      .select('status')
      .where('installation_id', '=', p.installationId)
      .forUpdate()
      .executeTakeFirst()
    // A duplicate enable job must not pull an update or uninstall back to enabled.
    if (!current || ['removed', 'uninstalled', 'notInstalled', 'uninstalling', 'updating'].includes(current.status)) return
    await registerModuleContributions(trx as any, release.release_id, release.extension_version_id, {enableExecutable: true})
    await projectStandard2Runtime(trx as any, {
      installationId: p.installationId,
      accountId: p.accountId,
      moduleId: p.moduleId,
      releaseId: release.release_id,
      status: 'registered',
      jobsPaused: false,
    })
    await projectExtensionLifecycle(trx as any, {
      installationId: p.installationId,
      accountId: p.accountId,
      productId: p.moduleId,
      state: 'ENABLED',
    })
    await trx.updateTable('greenfield_extension_installations').set({status: 'enabled', updated_at: new Date()}).where('installation_id', '=', p.installationId).execute()
    // D-PLUG-4: enabling the host restores the plugins the cascade disabled
    // while they were enabled.
    await cascadeHostLifecycle(trx as any, {accountId: p.accountId, hostModuleId: p.moduleId, action: 'enable'})
  })
}
