import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import {createDb, type ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'
import {DeveloperService} from './service.js'

type ProductAction = 'ACTIVATE' | 'SUSPEND' | 'TRANSFER'

/** Operator decisions use the existing publisher-trust principal, separate from the API and grantor logins. */
export class PublisherGovernanceService {
  private readonly developers: DeveloperService
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {
    this.developers = new DeveloperService(db, config)
  }

  async requestProduct(accountId: string, productId: string, action: ProductAction, recipientAccountId: unknown, reasonInput: unknown) {
    if (!['ACTIVATE', 'SUSPEND', 'TRANSFER'].includes(action)) throw moduleError('VALIDATION_FAILED', 'Invalid product action')
    const reason = requiredReason(reasonInput)
    const recipient = action === 'TRANSFER' ? requiredId(recipientAccountId, 'Recipient account') : null
    await this.developers.productDetail(accountId, productId)
    const result = await sql<{request_id: string}>`
      SELECT public.greenfield_product_governance_request(${productId}, ${accountId}, ${action}, ${recipient}, ${reason}) AS request_id
    `.execute(this.db)
    return this.db.selectFrom('greenfield_product_governance_requests').selectAll()
      .where('request_id', '=', result.rows[0]!.request_id).executeTakeFirstOrThrow()
  }

  async acceptTransfer(accountId: string, requestId: string) {
    try { await sql`SELECT public.greenfield_product_transfer_accept(${requestId}, ${accountId})`.execute(this.db) }
    catch (error) {
      if ((error as {code?: string})?.code === '42501') throw moduleError('FORBIDDEN', 'Only the proposed recipient may accept a pending transfer')
      throw error
    }
    return this.db.selectFrom('greenfield_product_governance_requests').selectAll()
      .where('request_id', '=', requestId).executeTakeFirstOrThrow()
  }

  async listRequests(operatorId: string, publisherId: string) {
    await this.requireAdmin(operatorId)
    const products = await this.db.selectFrom('greenfield_developer_products').select('product_id')
      .where('publisher_id', '=', publisherId).execute()
    if (!products.length) return {requests: [], events: []}
    const ids = products.map(row => row.product_id)
    const [requests, events] = await Promise.all([
      this.db.selectFrom('greenfield_product_governance_requests').selectAll()
        .where('product_id', 'in', ids).orderBy('created_at', 'desc').limit(200).execute(),
      this.db.selectFrom('greenfield_product_governance_events').selectAll()
        .where('product_id', 'in', ids).orderBy('occurred_at', 'desc').limit(500).execute(),
    ])
    return {requests, events}
  }

  async decide(operatorId: string, requestId: string, approve: unknown, reasonInput: unknown) {
    await this.requireAdmin(operatorId)
    if (approve !== true && approve !== false) throw moduleError('VALIDATION_FAILED', 'An explicit approval decision is required')
    const reason = requiredReason(reasonInput)
    await this.withGovernance(async authorityDb => {
      await sql`SELECT public.greenfield_product_governance_decide(${operatorId}, ${requestId}, ${approve}, ${reason})`.execute(authorityDb)
    })
    return this.db.selectFrom('greenfield_product_governance_requests').selectAll()
      .where('request_id', '=', requestId).executeTakeFirstOrThrow()
  }

  async setProgrammeState(operatorId: string, targetAccountId: string, state: string, reasonInput: unknown) {
    await this.requireAdmin(operatorId)
    const reason = requiredReason(reasonInput)
    await this.withGovernance(async authorityDb => {
      await sql`SELECT public.greenfield_programme_authority_set(${operatorId}, ${targetAccountId}, ${state}, ${reason})`.execute(authorityDb)
    })
    return this.db.selectFrom('greenfield_developer_programme_memberships').selectAll()
      .where('account_id', '=', targetAccountId).where('organisation_id', 'is', null).executeTakeFirstOrThrow()
  }

  async linkPublisherOwner(operatorId: string, publisherId: string, input: {accountId?: unknown; organisationId?: unknown; reason?: unknown}) {
    await this.requireAdmin(operatorId)
    const publisher = await this.db.selectFrom('greenfield_publishers').select('trust_level')
      .where('publisher_id', '=', publisherId).executeTakeFirst()
    if (!publisher) throw moduleError('NOT_FOUND', 'Publisher not found')
    if (publisher.trust_level !== 'firstParty') return this.developers.linkPublisherOwner(operatorId, publisherId, input)
    const accountId = requiredId(input.accountId, 'Owner account')
    const reason = requiredReason(input.reason)
    await this.withGovernance(async authorityDb => {
      await sql`SELECT public.greenfield_publisher_owner_authority_link(${operatorId}, ${publisherId}, ${accountId}, ${reason})`.execute(authorityDb)
    })
    const row = await this.db.selectFrom('greenfield_publisher_owners').selectAll()
      .where('publisher_id', '=', publisherId).where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {publisherOwnerId: row.publisher_owner_id, publisherId, ownerType: row.owner_type,
      accountId: row.account_id, organisationId: row.organisation_id, createdAt: row.created_at.toISOString()}
  }

  async verifyNamespace(operatorId: string, namespace: string, reasonInput: unknown) {
    await this.requireAdmin(operatorId)
    const reason = requiredReason(reasonInput)
    await this.withGovernance(async authorityDb => {
      await sql`SELECT public.greenfield_namespace_authority_verify(${operatorId}, ${namespace.toLowerCase()}, ${reason})`.execute(authorityDb)
    })
    return this.db.selectFrom('greenfield_publisher_namespaces').selectAll()
      .where('namespace', '=', namespace.toLowerCase()).executeTakeFirstOrThrow()
  }

  async verifyGithubSource(operatorId: string, productId: string, sourceId: string, reasonInput: unknown) {
    await this.requireAdmin(operatorId)
    const reason = requiredReason(reasonInput)
    const source = await this.db.selectFrom('greenfield_developer_source_connections').selectAll()
      .where('source_connection_id', '=', sourceId).where('product_id', '=', productId).executeTakeFirst()
    if (!source || source.provider !== 'github') throw moduleError('NOT_FOUND', 'GitHub source connection not found')
    if (operatorId === source.created_by_account_id) throw moduleError('FORBIDDEN', 'Source control review requires an independent operator')
    const repository = githubOwnerName(source.repository)
    if (!repository) throw moduleError('VALIDATION_FAILED', 'GitHub repository must be owner/name or a canonical GitHub URL')
    const repo = await githubJson<{id: number; full_name: string; default_branch: string}>(`repos/${repository}`)
    if (repo.full_name.toLowerCase() !== repository.toLowerCase()) throw moduleError('FORBIDDEN', 'GitHub repository redirect changed the claimed source')
    if (source.repository_id !== null && source.repository_id !== String(repo.id)) {
      throw moduleError('FORBIDDEN', 'GitHub repository identity changed after the source claim')
    }
    const commit = await githubJson<{sha: string}>(`repos/${repository}/commits/${encodeURIComponent(source.default_branch)}`)
    if (!/^[0-9a-f]{40}$/.test(commit.sha)) throw moduleError('FORBIDDEN', 'GitHub did not return an immutable source commit')
    const proof = await githubJson<{type: string; size: number; encoding: string; content: string}>(
      `repos/${repository}/contents/.well-known/modula-signing-source.json?ref=${commit.sha}`)
    if (proof.type !== 'file' || proof.encoding !== 'base64' || proof.size > 4096) {
      throw moduleError('FORBIDDEN', 'GitHub control proof must be a small repository file')
    }
    let statement: {productId?: string; sourceConnectionId?: string; challenge?: string}
    try { statement = JSON.parse(Buffer.from(proof.content.replace(/\s/g, ''), 'base64').toString('utf8')) }
    catch { throw moduleError('FORBIDDEN', 'GitHub control proof is not valid JSON') }
    if (statement.productId !== productId || statement.sourceConnectionId !== sourceId
      || statement.challenge !== source.signing_challenge) {
      throw moduleError('FORBIDDEN', 'GitHub control proof does not match the stored challenge')
    }
    const evidence = {sourceConnectionId: source.source_connection_id, productId: source.product_id,
      sourceBranch: source.default_branch, repository: source.repository, repositoryId: String(repo.id),
      commit: commit.sha, challenge: source.signing_challenge,
      proofPath: '.well-known/modula-signing-source.json'}
    await this.withGovernance(async authorityDb => {
      await sql`SELECT public.greenfield_source_authority_verify(${operatorId}, ${sourceId}, ${JSON.stringify(evidence)}::jsonb, ${reason})`
        .execute(authorityDb)
    })
    return this.db.selectFrom('greenfield_developer_source_connections')
      .select(['source_connection_id', 'product_id', 'provider', 'repository', 'repository_id',
        'default_branch', 'state', 'signing_verified_at', 'signing_verified_by_account_id'])
      .where('source_connection_id', '=', sourceId).executeTakeFirstOrThrow()
  }

  private async requireAdmin(accountId: string) {
    const account = await this.db.selectFrom('greenfield_accounts').select('primary_handle')
      .where('account_id', '=', accountId).executeTakeFirst()
    if (!account || !this.config.adminHandles.includes(account.primary_handle.toLowerCase())) {
      throw moduleError('FORBIDDEN', 'Publisher governance requires an operator account')
    }
  }

  private async withGovernance<T>(operation: (authorityDb: ModulaDb) => Promise<T>): Promise<T> {
    const url = this.config.publisherGovernanceDatabaseUrl
    if (!url || !databasePrincipal(url) || databasePrincipal(url) === databasePrincipal(this.config.databaseUrl)
      || databasePrincipal(url) === databasePrincipal(this.config.signingGrantorAndreiDatabaseUrl)
      || databasePrincipal(url) === databasePrincipal(this.config.signingGrantorMuseDatabaseUrl)) {
      throw moduleError('CAPABILITY_UNAVAILABLE', 'Independent publisher governance credentials are not configured')
    }
    const authorityDb = createDb(url, undefined, {max: 1, applicationName: 'modula-publisher-governance-authority'})
    try { return await operation(authorityDb) }
    catch (error) {
      if ((error as {code?: string})?.code === '42501') throw moduleError('FORBIDDEN', 'Publisher governance prerequisites or actor separation failed')
      throw error
    } finally { await authorityDb.destroy() }
  }
}

async function githubJson<T>(path: string): Promise<T> {
  const token = process.env.GREENFIELD_MODULE_GITHUB_TOKEN
  const response = await fetch(`https://api.github.com/${path}`, {headers: {
    Accept: 'application/vnd.github+json', 'User-Agent': 'modula-source-governance',
    ...(token ? {Authorization: `Bearer ${token}`} : {}),
  }, signal: AbortSignal.timeout(10_000)})
  if (!response.ok) throw moduleError('CAPABILITY_UNAVAILABLE', 'GitHub source control evidence could not be verified')
  return response.json() as Promise<T>
}

function githubOwnerName(value: string): string | null {
  const text = value.trim()
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})(?:\.git)?\/?$/.exec(text)
  const candidate = match ? match[1]! : text
  return /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(candidate) ? candidate : null
}

function requiredId(input: unknown, label: string): string {
  const value = typeof input === 'string' ? input.trim() : ''
  if (!value || value.length > 180) throw moduleError('VALIDATION_FAILED', `${label} is required`)
  return value
}

function requiredReason(input: unknown): string {
  const value = typeof input === 'string' ? input.trim() : ''
  if (value.length < 8 || value.length > 1000 || /PRIVATE KEY/i.test(value)) {
    throw moduleError('VALIDATION_FAILED', 'A public 8–1000 character reason is required')
  }
  return value
}

function databasePrincipal(connectionString: string | null): string | null {
  if (!connectionString) return null
  try { return new URL(connectionString).username || null }
  catch { return null }
}
