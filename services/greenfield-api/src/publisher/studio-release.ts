import {readFile} from 'node:fs/promises'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {DeveloperService} from '../developers/service.js'
import {GreenfieldGithubReleaseSyncService, type GithubReleaseSource} from '../modules/github-release-sync-service.js'
import {consoleError, PublisherConsoleError} from './release-job-core.js'
import type {PublisherReleaseConsoleService} from './release-job-service.js'
import {PublisherOnlineSigningAuthority} from './signing-authority.js'
import {mainChanged, prepareMainBuild} from './studio-main.js'
import {buildStudioPackage, checkBeta, parseStudioRecipe, studioDigest, studioTemplate, type StudioRecipe} from './studio-package.js'

type Target = {publisherId: string; productId: string; repository: string; repositoryId: string
  templateSha256: string; licenceEvidence: string; tokenFile: string}
type Candidate = ReturnType<typeof buildStudioPackage>
const unavailable = (): never => consoleError('GITHUB_UNAVAILABLE', 'Cannot stage this exact private prerelease. Check the repository, existing tags and Studio configuration.')
const conflict = (): never => consoleError('VERSION_CONFLICT', 'The release or source changed. Prepare it again or choose a new beta version.')

async function targetFor(recipe: StudioRecipe, template: Buffer): Promise<Target> {
  const path = process.env.MODULA_STUDIO_TARGETS_FILE
  if (path) {
    const targets = await readFile(path, 'utf8').then(t => JSON.parse(t)).catch(() => null)
    if (Array.isArray(targets)) {
      const match = targets.filter(t => t?.repository === recipe.repository && t?.productId === recipe.productId &&
        t?.publisherId === recipe.publisherId && t?.templateSha256 === studioDigest(template) &&
        typeof t.repositoryId === 'string' && /^[1-9]\d+$/.test(t.repositoryId) &&
        typeof t.licenceEvidence === 'string' && /^[a-zA-Z0-9._:-]{3,120}$/.test(t.licenceEvidence) &&
        typeof t.tokenFile === 'string' && t.tokenFile.startsWith('/'))
      if (match.length === 1) return match[0]
    }
  }
  return consoleError('SIGNING_NOT_CONFIGURED', 'An operator must enable this product, reviewed template and private repository for Studio staging')
}

/** An operator allowlists one private repository per product and provides its own
 * repository-scoped GitHub App installation token file. Never use a user's
 * bearer, the general sync token, arbitrary URLs or repository code. */
export class PrivateStudioRepository {
  constructor(private readonly target: Target, private readonly transport: typeof fetch = fetch) {}

  private async request(path: string, method = 'GET', body?: object, optional = false) {
    const upload = Buffer.isBuffer(body)
    try {
      const token = (await readFile(this.target.tokenFile, 'utf8')).trim()
      if (!token || /[\s\0]/.test(token)) return unavailable()
      const host = upload ? 'uploads.github.com' : 'api.github.com'
      const response = await this.transport('https://' + host + '/repos/' + this.target.repository + path, {
        method, signal: AbortSignal.timeout(15000), redirect: 'error',
        headers: {authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
          'content-type': upload ? 'application/octet-stream' : 'application/json'},
        body: upload ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
      })
      if (optional && response.status === 404) return null
      if (!response.ok) return unavailable()
      return await response.json() as Record<string, unknown>
    } catch { return unavailable() }
  }

  async head(branch: string) {
    const repo = await this.request('')
    if (!repo || repo.private !== true || repo.full_name !== this.target.repository ||
        String(repo.id) !== this.target.repositoryId || repo.default_branch !== branch || repo.archived ||
        !/^[\w][\w/.-]*$/.test(branch) || branch.includes('..')) return unavailable()
    const ref = await this.request('/commits/' + encodeURIComponent(branch))
    return typeof ref?.sha === 'string' && /^[a-f0-9]{40}$/.test(ref.sha) ? ref.sha : unavailable()
  }

  async stage(candidate: Candidate, commit: string, recheck: () => Promise<void>) {
    const {releaseTag, packageFile, packageBytes, provenance} = candidate
    if (!packageBytes || !provenance) return conflict()
    const artifacts = [[packageFile, packageBytes], [releaseTag + '.provenance.json', provenance]] as const
    // A replay can only adopt byte-identical assets. Never overwrite another tag,
    // delete an operator's draft, change an existing release or mark it latest.
    const exists = await this.request('/releases/tags/' + releaseTag, 'GET', undefined, true)
    if (exists) {
      const assets = exists.assets as {name: string; digest: string}[]
      if (exists.tag_name !== releaseTag || exists.draft !== false || exists.prerelease !== true ||
          !Array.isArray(assets) || assets.length !== 2 ||
          !artifacts.every(([name, bytes]) => assets.some(a => a.name === name && a.digest === 'sha256:' + studioDigest(bytes)))) return conflict()
      return
    }
    if (await this.request('/git/ref/tags/' + releaseTag, 'GET', undefined, true)) return conflict()
    await recheck()
    const created = await this.request('/releases', 'POST', {tag_name: releaseTag, target_commitish: commit,
      name: releaseTag, prerelease: true, draft: true, make_latest: 'false',
      body: 'Unsigned Studio beta candidate. The tag pins the verified repository baseline. The attached recipe and trusted template produce the package. Requires separate GreenField review.'})
    if (!created || !Number.isSafeInteger(created.id) || created.draft !== true || created.tag_name !== releaseTag) return unavailable()
    const path = '/releases/' + created.id
    for (const [name, bytes] of artifacts) {
      const saved = await this.request(path + '/assets?name=' + encodeURIComponent(name), 'POST', bytes)
      if (saved?.name !== name || saved.digest !== 'sha256:' + studioDigest(bytes)) return unavailable()
    }
    await recheck()
    const finished = await this.request(path, 'PATCH', {draft: false, prerelease: true, make_latest: 'false'})
    if (!finished || finished.tag_name !== releaseTag || finished.prerelease !== true || finished.draft !== false) return unavailable()
  }
}

export class StudioReleaseService {
  private readonly signing: PublisherOnlineSigningAuthority
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig, private readonly jobs: PublisherReleaseConsoleService,
    private readonly reader: GithubReleaseSource, private readonly transport: typeof fetch = fetch) {
    this.signing = new PublisherOnlineSigningAuthority(db, config)
  }

  private async binding(accountId: string, input: StudioRecipe, target: Target) {
    const grant = await this.signing.requireAuthorization({accountId, publisherId: input.publisherId,
      moduleId: input.productId, sourceRepository: input.repository})
    const row = await this.db.selectFrom('greenfield_developer_source_connections as s')
      .innerJoin('greenfield_developer_products as p', 'p.product_id', 's.product_id')
      .select(['s.repository', 's.default_branch', 's.source_connection_id', 'p.visibility'])
      .where('p.visibility', 'in', ['PRIVATE', 'BETA'])
      .where('p.kind', '=', input.kind).where('p.product_id', '=', input.productId).where('p.publisher_id', '=', input.publisherId)
      .where('s.repository_id', '=', target.repositoryId).where('s.signing_verified_at', 'is not', null)
      .where('s.state', '=', 'ACTIVE').where('s.provider', '=', 'github').executeTakeFirst()
    if (!row || row.repository.replace(/^https:\/\/github\.com\//, '').replace(/(?:\.git)?\/?$/, '') !== input.repository) {
      return consoleError('SIGNING_AUTHORIZATION_REQUIRED', 'Verify the registered GitHub repository, product type and Private or Beta audience before staging')
    }
    return {branch: row.default_branch, audience: row.visibility, id: row.source_connection_id, epoch: grant.productEpoch, grant: grant.grantId, firstParty: grant.firstParty}
  }

  async run(accountId: string, body: Record<string, unknown>, submit: boolean) {
    if (Object.hasOwn(body, 'mainProductId')) {
      if (Object.hasOwn(body, 'recipe') || typeof body.beta !== 'boolean' ||
          (submit && (!body.beta || typeof body.reviewSha256 !== 'string'))) {
        return consoleError('INVALID_REQUEST', 'Choose one source and review the exact beta before submission')
      }
      const sync = new GreenfieldGithubReleaseSyncService(this.db, this.reader)
      const result = await prepareMainBuild(this.db, this.config, sync, accountId, body.mainProductId, body.beta, this.transport)
      if (!submit) return {...result.summary, archive: result.archive.toString('base64')}
      if (!result.verified || body.reviewSha256 !== result.reviewSha256) return mainChanged()
      const {repository, productId, releaseTag} = result.verified
      const {job} = await this.jobs.createMainJob(accountId, productId, repository, releaseTag, result.key)
      const bound = await this.db.selectFrom('greenfield_publisher_release_jobs').select('job_id')
        .where('job_id', '=', job.jobId).where('created_by_account_id', '=', accountId)
        .where('idempotency_key', '=', result.key).executeTakeFirst()
      if (!bound) return mainChanged()
      return job.state === 'created' ? this.jobs.validate(accountId, job.jobId) : job
    }
    const input = parseStudioRecipe(body.recipe, !submit && body.beta === false ? 'private' : 'beta')
    if (typeof body.beta !== 'boolean' || (submit && (!body.beta || typeof body.reviewSha256 !== 'string'))) {
      return consoleError('INVALID_REQUEST', 'Choose private or review beta before submitting')
    }
    try { await new DeveloperService(this.db, this.config).requirePublisherAccess(accountId, input.publisherId) }
    catch { return consoleError('FORBIDDEN_NOT_PUBLISHER', 'Select a publisher you manage') }
    const template = await studioTemplate()
    if (!body.beta) {
      const {archive} = buildStudioPackage(input, template)
      return {archive: archive.toString('base64'), sha256: studioDigest(archive)}
    }
    checkBeta(input)
    if (!this.config.moduleGithubSyncEnabled || process.env.MODULA_ONLINE_SIGNING_ENABLED !== 'true') {
      return consoleError('SIGNING_NOT_CONFIGURED', 'Online signing and GitHub release sync must be enabled')
    }
    const target = await targetFor(input, template)
    const binding = await this.binding(accountId, input, target)
    const repo = new PrivateStudioRepository(target, this.transport)
    const commit = await repo.head(binding.branch)
    const candidate = buildStudioPackage(input, template, {commit, firstParty: binding.firstParty, licenceEvidence: target.licenceEvidence})
    const {packageBytes, releaseTag, archive} = candidate
    if (!packageBytes) return conflict()
    const packageSha256 = studioDigest(packageBytes)
    const reviewSha256 = studioDigest(JSON.stringify({accountId, commit, binding, releaseTag, packageSha256, sha256: studioDigest(archive)}))
    if (!submit) return {archive: archive.toString('base64'), sha256: studioDigest(archive), commit, releaseTag, packageSha256, reviewSha256}
    if (body.reviewSha256 !== reviewSha256) return conflict()
    const recheck = async () => {
      if (JSON.stringify(binding) !== JSON.stringify(await this.binding(accountId, input, target)) ||
          await repo.head(binding.branch) !== commit) conflict()
    }
    await repo.stage(candidate, commit, recheck)
    try {
      const readBack = await new GreenfieldGithubReleaseSyncService(this.db, this.reader)
        .fetchVerified({repository: input.repository, releaseTag})
      if (readBack.releaseCommit !== commit || readBack.packageSha256 !== packageSha256 ||
          readBack.productId !== input.productId || readBack.evidence.signature) return conflict()
    } catch (error) {
      if (error instanceof PublisherConsoleError) throw error
      return unavailable()
    }
    await recheck()
    const key = 'studio:' + packageSha256 + ':' + reviewSha256
    const result = await this.jobs.createJob(accountId, input.productId, {sourceRepository: input.repository, releaseTag}, key)
    const bound = await this.db.selectFrom('greenfield_publisher_release_jobs')
      .select('job_id').where('job_id', '=', result.job.jobId).where('created_by_account_id', '=', accountId)
      .where('idempotency_key', '=', key).executeTakeFirst()
    if (!bound) return conflict()
    if (result.job.state !== 'created') return result.job
    return this.jobs.validate(accountId, result.job.jobId)
  }
}
