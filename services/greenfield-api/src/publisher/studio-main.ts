import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {DeveloperService} from '../developers/service.js'
import type {GreenfieldGithubReleaseSyncService} from '../modules/github-release-sync-service.js'
import {consoleError} from './release-job-core.js'
import {PublisherOnlineSigningAuthority} from './signing-authority.js'
import {buildMainPackage} from './studio-main-package.js'
import {MainRepository, mainTarget, type MainTarget} from './studio-main-source.js'
import {studioDigest} from './studio-package.js'

const denied = (): never => consoleError('SIGNING_AUTHORIZATION_REQUIRED', 'Verify ownership and the active GitHub main source for this private or beta product')
export const mainChanged = (): never => consoleError('VERSION_CONFLICT', 'The main build or its authorization changed. Review it again.')

async function binding(db: ModulaDb, config: AppConfig, target: MainTarget, accountId: string, beta: boolean) {
  const {productId, publisherId, repository, repositoryId, kind} = target
  const developer = new DeveloperService(db, config)
  const product = await developer.requireProductAccess(accountId, productId).catch(denied)
  await developer.requirePublisherAccess(accountId, publisherId).catch(denied)
  if (product.publisher_id !== publisherId || product.kind !== kind || product.state !== 'ACTIVE' ||
      !['BETA', 'PRIVATE'].includes(product.visibility)) return denied()
  const sources = await db.selectFrom('greenfield_developer_source_connections')
    .select(['repository', 'source_connection_id', 'signing_verified_at'])
    .where('product_id', '=', productId).where('repository_id', '=', repositoryId)
    .where('default_branch', '=', 'main').where('provider', '=', 'github')
    .where('state', '=', 'ACTIVE').where('signing_verified_at', 'is not', null).execute()
  const source = sources[0]
  if (sources.length !== 1 || !source || source.repository.replace(/^https:\/\/github\.com\//, '').replace(/(?:\.git)?\/?$/, '') !== repository) return denied()
  const grant = beta ? await new PublisherOnlineSigningAuthority(db, config).requireAuthorization({
    accountId, publisherId, moduleId: productId, sourceRepository: repository,
  }) : null
  if (beta && (!target.allowBeta || grant?.firstParty !== target.firstParty)) return denied()
  return {accountId, publisherId, productId, repositoryId, sourceId: source.source_connection_id,
    verified: source.signing_verified_at, audience: product.visibility, epoch: grant?.productEpoch, grant: grant?.grantId}
}

/** Recomputed by both the authenticated API and the separate job preparer.
 * Only the immutable package and its approval facts reach the signing runner. */
export async function prepareMainBuild(db: ModulaDb, config: AppConfig, sync: GreenfieldGithubReleaseSyncService,
  accountId: string, productId: unknown, beta: boolean, transport?: typeof fetch) {
  if (!config.moduleGithubSyncEnabled || (beta && process.env.MODULA_ONLINE_SIGNING_ENABLED !== 'true')) {
    return consoleError('SIGNING_NOT_CONFIGURED', 'Enable the repository reader and, for beta, online signing')
  }
  const target = await mainTarget(productId)
  const original = JSON.stringify(await binding(db, config, target, accountId, beta))
  const repo = new MainRepository(target, transport)
  const snapshot = await repo.snapshot()
  const {archive, packageBytes, provenance, releaseTag, commit, version, title, channel} = await buildMainPackage(target, snapshot, beta)
  const {repository, kind} = target
  const verified = packageBytes && provenance ? sync.verifyMainBuild({repository, releaseTag, commit, packageBytes, provenance}) : null
  if (commit !== await repo.head() || original !== JSON.stringify(await binding(db, config, target, accountId, beta))) return mainChanged()
  const sha256 = studioDigest(archive)
  const packageSha256 = verified?.packageSha256
  const reviewSha256 = studioDigest(JSON.stringify({original, commit, releaseTag, packageSha256, sha256}))
  const summary = {repository, productId: target.productId, kind, commit, version, title, channel, sha256,
    ...(beta ? {packageSha256, reviewSha256, releaseTag} : {})}
  return {verified, summary, archive, reviewSha256, key: 'main:' + packageSha256 + ':' + reviewSha256}
}
