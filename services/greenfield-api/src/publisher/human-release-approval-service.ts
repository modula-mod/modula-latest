import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import {createDb, type ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'

/** Review of exact release bytes by a bound, strong-authenticated approver principal. */
export class HumanReleaseApprovalService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async candidate(operatorAccountId: string, jobId: string) {
    await this.requireApprover(operatorAccountId)
    const id = requiredJobId(jobId)
    const job = await this.db.selectFrom('greenfield_publisher_release_jobs')
      .select([
        'job_id', 'publisher_id', 'module_id', 'created_by_account_id', 'source_repository',
        'release_tag', 'source_commit', 'artifact_sha256', 'state', 'approval_candidate_sha256',
        'approval_candidate_facts', 'approval_candidate_at', 'permission_delta',
        'approval_sha256', 'approved_by_account_id',
      ])
      .where('job_id', '=', id).executeTakeFirst()
    if (!job) throw moduleError('NOT_FOUND', 'Release job was not found')
    return job
  }

  async approve(operatorAccountId: string, jobId: string, input: {candidateSha256?: unknown; evidenceReference?: unknown}) {
    const authorityUrl = await this.requireApprover(operatorAccountId)
    const id = requiredJobId(jobId)
    const digest = typeof input.candidateSha256 === 'string' ? input.candidateSha256.trim().toLowerCase() : ''
    const evidence = typeof input.evidenceReference === 'string' ? input.evidenceReference.trim() : ''
    if (!/^[0-9a-f]{64}$/.test(digest) || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{2,239}$/.test(evidence)) {
      throw moduleError('VALIDATION_FAILED', 'An exact candidate digest and safe evidence reference are required')
    }
    const result = await this.withApprover(authorityUrl, async authorityDb => {
      const approval = await sql<{approved_sha256: string}>`
        SELECT public.greenfield_release_approver_record_authenticated(
          ${operatorAccountId}, ${id}, ${digest}, ${evidence}
        ) AS approved_sha256
      `.execute(authorityDb)
      return approval.rows[0]?.approved_sha256
    })
    if (result !== digest) throw moduleError('CAPABILITY_UNAVAILABLE', 'Release approval returned inconsistent facts')
    return {jobId: id, candidateSha256: digest, approvedByAccountId: operatorAccountId}
  }

  async invalidate(operatorAccountId: string, jobId: string, reasonInput: unknown) {
    const authorityUrl = await this.requireApprover(operatorAccountId)
    const id = requiredJobId(jobId)
    const reason = typeof reasonInput === 'string' ? reasonInput.trim() : ''
    if (reason.length < 8 || reason.length > 500 || /PRIVATE KEY/i.test(reason)) {
      throw moduleError('VALIDATION_FAILED', 'A public 8–500 character reason is required')
    }
    const invalidated = await this.withApprover(authorityUrl, async authorityDb => {
      const result = await sql<{invalidated: boolean}>`
        SELECT public.greenfield_release_approver_invalidate_authenticated(
          ${operatorAccountId}, ${id}, ${reason}
        ) AS invalidated
      `.execute(authorityDb)
      return result.rows[0]?.invalidated === true
    })
    return {jobId: id, invalidated}
  }

  private async requireApprover(accountId: string): Promise<string> {
    const human = accountId === this.config.releaseApproverHumanAccountId
    const founder = accountId === this.config.releaseApproverFounderAccountId
    if (!human && !founder) throw moduleError('FORBIDDEN', 'Release approval requires a bound approver account')
    const url = human ? this.config.releaseApproverHumanDatabaseUrl : this.config.releaseApproverFounderDatabaseUrl
    const expectedRole = human ? 'r2_release_approver_human' : 'r2_release_approver_founder'
    if (!url || databasePrincipal(url) !== expectedRole
      || databasePrincipal(url) === databasePrincipal(this.config.databaseUrl)
      || databasePrincipal(url) === databasePrincipal(this.config.signingGrantorAndreiDatabaseUrl)
      || databasePrincipal(url) === databasePrincipal(this.config.signingGrantorMuseDatabaseUrl)
      || (human && databasePrincipal(url) === databasePrincipal(this.config.releaseApproverFounderDatabaseUrl))
      || (founder && databasePrincipal(url) === databasePrincipal(this.config.releaseApproverHumanDatabaseUrl))) {
      throw moduleError('CAPABILITY_UNAVAILABLE', 'Release approver principal is unavailable')
    }
    const account = await this.db.selectFrom('greenfield_accounts').select('status')
      .where('account_id', '=', accountId).executeTakeFirst()
    const verifiedEmail = await this.db.selectFrom('greenfield_auth_identities').select('identity_id')
      .where('account_id', '=', accountId).where('kind', '=', 'email')
      .where('verified_at', 'is not', null).executeTakeFirst()
    const strongMethod = await this.db.selectFrom('greenfield_authentication_methods').select('method_id')
      .where('account_id', '=', accountId).where('state', '=', 'active')
      .where('method_type', 'in', ['passkey', 'totp']).executeTakeFirst()
    if (account?.status !== 'active' || !verifiedEmail || !strongMethod) {
      throw moduleError('FORBIDDEN', 'Approver account is not verified and strong-authenticated')
    }
    return url
  }

  private async withApprover<T>(url: string, operation: (db: ModulaDb) => Promise<T>): Promise<T> {
    const authorityDb = createDb(url, undefined, {max: 1, applicationName: 'modula-human-release-approver'})
    try { return await operation(authorityDb) }
    catch (error) {
      if ((error as {code?: string})?.code === '42501') throw moduleError('FORBIDDEN', 'Release approval authority or candidate eligibility failed')
      if ((error as {code?: string})?.code === '22023') throw moduleError('VALIDATION_FAILED', 'Release approval evidence is invalid')
      throw error
    } finally { await authorityDb.destroy() }
  }
}

function requiredJobId(input: string): string {
  const value = input.trim()
  if (!/^prj_[0-9a-f-]{36}$/.test(value)) throw moduleError('VALIDATION_FAILED', 'Invalid release job ID')
  return value
}

function databasePrincipal(connectionString: string | null | undefined): string | null {
  if (!connectionString) return null
  try { return new URL(connectionString).username || null }
  catch { return null }
}
